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

  const targets = [
    `https://vkvideo.ru/video${parsed.oid}_${parsed.vid}`,
    `https://vk.com/video${parsed.oid}_${parsed.vid}`,
    `https://vk.com/video_ext.php?oid=${parsed.oid}&id=${parsed.vid}`
  ];

  for (const targetUrl of targets) {
    try {
      const res = await fetchWithTimeout(targetUrl, 12000);

      if (res.status === 404 || res.status === 410) {
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            videoId: parsed.videoId,
            url: rawUrl,
            status: "DEAD",
            details: `HTTP ${res.status} (Not Found)`
          })
        };
      }

      if (!res.ok) continue;

      const classification = classifyVkHtml(parsed.videoId, res.html);
      if (classification) {
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            ...classification,
            url: rawUrl
          })
        };
      }
    } catch {
      // Try next endpoint
    }
  }

  return {
    statusCode: 200,
    headers,
    body: JSON.stringify({
      videoId: parsed.videoId,
      url: rawUrl,
      status: "ERROR",
      details: "VK Server Timeout — Click Retry Failed"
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

async function fetchWithTimeout(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "GET",
      redirect: "follow",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept":
          "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9,ru;q=0.8"
      },
      signal: controller.signal
    });
    clearTimeout(timer);
    return { status: res.status, ok: res.ok, html: await res.text() };
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

function classifyVkHtml(videoId, html) {
  const lower = html.toLowerCase();

  // Skip bot-challenge shell so next endpoint is tried
  if (lower.includes("isredirectchallenge") || lower.includes("errorcode=11300")) {
    return null;
  }

  // 1. Explicit DEAD / Copyright / Deleted markers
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
    "you might find something you like",
    "вдруг что-то приглянётся",
    "channel has been blocked",
    "сообщество заблокировано",
    "доступ к видеозаписи ограничен"
  ];
  if (deadMarkers.some((m) => lower.includes(m))) {
    return { videoId, status: "DEAD", details: "Deleted / Removed / Unavailable" };
  }

  // Extract Video Title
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
    /^(vk\s*video|вконтакте|vk|error|ошибка|404|access denied|доступ ограничен|sign in|вход)$/i.test(
      cleanTitle
    );
  const titleSuffix = !isGenericTitle ? ` — ${cleanTitle}` : "";

  // 2. PAID / Exclusive Subscription (VK Donut)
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
      details: `Paid Subscription Required${titleSuffix}`
    };
  }

  // 3. SIGN-IN ONLY / Auth Required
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
      details: `Signed-in users only${titleSuffix}`
    };
  }

  // 4. ACTIVE (Publicly accessible, including region-locked titles)
  if (!isGenericTitle) {
    const isGeo =
      lower.includes("unavailable in your region") ||
      lower.includes("недоступно в вашем регионе");
    return {
      videoId,
      status: "LIVE",
      details: isGeo ? `Active (Region-Locked) — ${cleanTitle}` : `Active — ${cleanTitle}`
    };
  }

  if (/property=["']og:video/i.test(html) || /"video_id":\s*-?\d+/i.test(html)) {
    return { videoId, status: "LIVE", details: "Active — Video metadata verified" };
  }

  return { videoId, status: "DEAD", details: "Removed / Private / Not Found" };
}