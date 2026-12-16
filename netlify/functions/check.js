exports.handler = async function (event) {
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Content-Type": "application/json; charset=utf-8"
  };

  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 204, headers, body: "" };
  }

  const rawUrl = (event.queryStringParameters && event.queryStringParameters.url) || "";
  const parsed = parseVkVideoUrl(rawUrl);

  if (!parsed) {
    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        videoId: "-",
        url: rawUrl,
        status: "DEAD",
        details: "Invalid VK Video URL"
      })
    };
  }

  const canonicalUrl = `https://vk.com/video${parsed.oid}_${parsed.vid}`;
  const oembedUrl = `https://vk.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`;
  const mobileUrl = `https://m.vk.com/video${parsed.oid}_${parsed.vid}`;

  // Run oEmbed API + Mobile page in parallel for fast, reliable detection
  const [oembedRes, mobileRes] = await Promise.all([
    fetchJsonSafe(oembedUrl, 6000),
    fetchTextSafe(mobileUrl, 6000)
  ]);

  // 1. Check Mobile HTML first for explicit PAID / SIGN-IN / DEAD markers
  if (mobileRes && mobileRes.html) {
    const mobileClass = classifyMobileHtml(parsed.videoId, mobileRes.html);
    if (mobileClass) {
      // Enrich title from oEmbed if available
      if (oembedRes && oembedRes.data && oembedRes.data.title && !mobileClass.hasTitle) {
        mobileClass.details = `${mobileClass.details} — ${oembedRes.data.title}`;
      }
      delete mobileClass.hasTitle;
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ ...mobileClass, url: rawUrl })
      };
    }
  }

  // 2. Check oEmbed API response (works reliably from cloud/Netlify IPs)
  if (oembedRes) {
    if (oembedRes.status === 200 && oembedRes.data && oembedRes.data.title) {
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          videoId: parsed.videoId,
          url: rawUrl,
          status: "LIVE",
          details: `Active — ${oembedRes.data.title}`
        })
      };
    }

    if (oembedRes.status === 404 || oembedRes.status === 400) {
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          videoId: parsed.videoId,
          url: rawUrl,
          status: "DEAD",
          details: "Deleted / Removed / Not Found"
        })
      };
    }

    if (oembedRes.status === 403 || oembedRes.status === 401) {
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          videoId: parsed.videoId,
          url: rawUrl,
          status: "SIGNIN",
          details: "Signed-in users only / Private Access"
        })
      };
    }
  }

  // 3. Fallback if mobile page returned 404
  if (mobileRes && (mobileRes.status === 404 || mobileRes.status === 410)) {
    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        videoId: parsed.videoId,
        url: rawUrl,
        status: "DEAD",
        details: `HTTP ${mobileRes.status} (Not Found)`
      })
    };
  }

  return {
    statusCode: 200,
    headers,
    body: JSON.stringify({
      videoId: parsed.videoId,
      url: rawUrl,
      status: "ERROR",
      details: `Debug: oEmbed=${oembedRes ? oembedRes.status : "fail"}, m=${mobileRes ? mobileRes.status : "fail"}`
    })
  };
};

function parseVkVideoUrl(rawUrl) {
  try {
    const u = new URL(rawUrl.trim());
    const host = u.hostname.toLowerCase();
    if (!host.includes("vkvideo.ru") && !host.includes("vk.com")) return null;
    const match =
      u.pathname.match(/video(-?\d+)_(\d+)/i) ||
      u.search.match(/z=video(-?\d+)_(\d+)/i);
    if (!match) return null;
    return {
      oid: match[1],
      vid: match[2],
      videoId: `${match[1]}_${match[2]}`
    };
  } catch {
    return null;
  }
}

async function fetchJsonSafe(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; oEmbedClient/1.0)",
        "Accept": "application/json"
      },
      signal: controller.signal
    });
    clearTimeout(timer);
    let data = null;
    try {
      data = await res.json();
    } catch {}
    return { status: res.status, data };
  } catch {
    clearTimeout(timer);
    return null;
  }
}

async function fetchTextSafe(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "GET",
      redirect: "follow",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9,ru;q=0.8"
      },
      signal: controller.signal
    });
    clearTimeout(timer);
    return { status: res.status, html: await res.text() };
  } catch {
    clearTimeout(timer);
    return null;
  }
}

function classifyMobileHtml(videoId, html) {
  const lower = html.toLowerCase();

  if (lower.includes("isredirectchallenge") || lower.includes("errorcode=11300")) {
    return null;
  }

  const deadMarkers = [
    "due to a copyright claim",
    "copyright claim",
    "video has been removed",
    "видеозапись была удалена",
    "видео удалено",
    "video is unavailable",
    "video unavailable",
    "видео недоступно",
    "page not found",
    "запись не найдена",
    "видеозапись не найдена",
    "изъято по обращению правообладателя",
    "channel has been blocked",
    "сообщество заблокировано",
    "доступ к видеозаписи ограничен"
  ];
  if (deadMarkers.some((m) => lower.includes(m))) {
    return { videoId, status: "DEAD", details: "Deleted / Removed / Unavailable", hasTitle: false };
  }

  const ogTitle =
    html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i);
  const titleTag = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  const rawTitle = (ogTitle && ogTitle[1]) || (titleTag && titleTag[1]) || "";
  const cleanTitle = rawTitle
    .replace(/\s*\|\s*VK.*$/i, "")
    .replace(/\s*—\s*VK.*$/i, "")
    .replace(/\s*-\s*VK.*$/i, "")
    .replace(/\s*\|\s*ВКонтакте.*$/i, "")
    .trim();

  const isGenericTitle =
    !cleanTitle ||
    /^(vk\s*video|вконтакте|vk|error|ошибка|404|access denied|доступ ограничен|sign in|вход|mobile version)$/i.test(
      cleanTitle
    );
  const titleSuffix = !isGenericTitle ? ` — ${cleanTitle}` : "";

  const paidMarkers = [
    "unlock this and other exclusive videos",
    "exclusive videos from the author",
    "по подписке за",
    "эксклюзивное видео",
    "доступно по подписке",
    "только для донов",
    "подписка vk donut",
    '"is_donut":true',
    '"is_donut": true'
  ];
  if (paidMarkers.some((m) => lower.includes(m))) {
    return {
      videoId,
      status: "PAID",
      details: `Paid Subscription Required${titleSuffix}`,
      hasTitle: !isGenericTitle
    };
  }

  const signInMarkers = [
    "signed-in users only",
    "sign in to account",
    "только для авторизованных",
    "войдите в аккаунт",
    "доступно только зарегистрированным",
    "войдите, чтобы посмотреть",
    "авторизуйтесь, чтобы",
    "log in to watch",
    '"need_auth":true',
    '"need_auth": true'
  ];
  if (signInMarkers.some((m) => lower.includes(m))) {
    return {
      videoId,
      status: "SIGNIN",
      details: `Signed-in users only${titleSuffix}`,
      hasTitle: !isGenericTitle
    };
  }

  if (!isGenericTitle) {
    const isGeo =
      lower.includes("unavailable in your region") ||
      lower.includes("недоступно в вашем регионе");
    return {
      videoId,
      status: "LIVE",
      details: isGeo ? `Active (Region-Locked) — ${cleanTitle}` : `Active — ${cleanTitle}`,
      hasTitle: true
    };
  }

  return null;
}
