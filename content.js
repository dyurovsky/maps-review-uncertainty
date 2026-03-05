(function () {
  const INLINE_ID = "review-uncertainty-inline";
  const ALPHA = 0.05; // 95% confidence
  const Z_95 = 1.959963984540054;
  const UPDATE_DEBOUNCE_MS = 500;

  // Heuristic priors for v1 calibration. Values are on 1..5 star scale.
  const PRIOR_TABLE = {
    default: {
      default: {
        local: { mu: 4.2, tau2: 0.06 },
        visitor: { mu: 4.3, tau2: 0.08 }
      },
      restaurant: {
        local: { mu: 4.15, tau2: 0.06 },
        visitor: { mu: 4.28, tau2: 0.08 }
      },
      hotel: {
        local: { mu: 4.1, tau2: 0.07 },
        visitor: { mu: 4.3, tau2: 0.09 }
      },
      attraction: {
        local: { mu: 4.05, tau2: 0.08 },
        visitor: { mu: 4.35, tau2: 0.1 }
      }
    },
    nyc: {
      default: {
        local: { mu: 4.18, tau2: 0.06 },
        visitor: { mu: 4.32, tau2: 0.08 }
      },
      restaurant: {
        local: { mu: 4.16, tau2: 0.06 },
        visitor: { mu: 4.3, tau2: 0.08 }
      },
      hotel: {
        local: { mu: 4.05, tau2: 0.07 },
        visitor: { mu: 4.31, tau2: 0.09 }
      },
      attraction: {
        local: { mu: 3.98, tau2: 0.09 },
        visitor: { mu: 4.36, tau2: 0.11 }
      }
    }
  };

  let lastUrl = location.href;
  let debounceTimer = null;

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function normalizeSpaces(text) {
    return text.replace(/\s+/g, " ").trim();
  }

  function parseCountFromText(text) {
    if (!text) return null;
    const t = normalizeSpaces(text);

    let m = t.match(/^\(\s*(\d[\d\s,\.\u00A0]*)\s*\)$/);
    if (!m) m = t.match(/^(\d[\d\s,\.\u00A0]*)\s*(reviews?|ratings?)$/i);
    if (!m) return null;

    const count = Number(m[1].replace(/[^\d]/g, ""));
    if (!Number.isFinite(count) || count <= 0) return null;

    return count;
  }

  function parseRatingFromText(text) {
    if (!text) return null;
    const t = normalizeSpaces(text);

    let m = t.match(/^(?:rating\s*)?([1-5](?:[.,]\d+)?)$/i);
    if (!m) {
      m = t.match(/([1-5](?:[.,]\d+)?)(?=\s*(?:★|stars?|$))/i);
    }
    if (!m) return null;

    const rating = Number(m[1].replace(",", "."));
    if (!Number.isFinite(rating) || rating < 1 || rating > 5) return null;

    return rating;
  }

  function findRatingNearReviewCount(reviewEl) {
    let sibling = reviewEl.previousElementSibling;
    let hops = 0;
    while (sibling && hops < 5) {
      const r = parseRatingFromText(sibling.textContent || "");
      if (r !== null) return r;
      sibling = sibling.previousElementSibling;
      hops += 1;
    }

    const row = reviewEl.parentElement;
    if (row) {
      const r = parseRatingFromText(row.textContent || "");
      if (r !== null) return r;
    }

    return null;
  }

  function findReviewDataFromHeaderRow() {
    const panel = document.querySelector('div[role="main"]') || document.body;
    if (!panel) return null;

    const tokens = panel.querySelectorAll("span, button");
    for (const token of tokens) {
      const count = parseCountFromText(token.textContent || "");
      if (count === null) continue;

      const rating = findRatingNearReviewCount(token);
      if (rating === null) continue;

      return {
        rating,
        count,
        anchorNode: token,
        rowText: normalizeSpaces(token.parentElement ? token.parentElement.textContent || "" : "")
      };
    }

    return null;
  }

  function hoeffdingHalfWidth(n, alpha, rangeWidth) {
    return rangeWidth * Math.sqrt(Math.log(2 / alpha) / (2 * n));
  }

  function normalHalfWidth(variance, n) {
    if (!Number.isFinite(variance) || variance < 0 || n <= 0) return null;
    return Z_95 * Math.sqrt(variance / n);
  }

  function parseHistogramLabel(label) {
    if (!label) return null;
    const text = normalizeSpaces(label);

    let m = text.match(/([1-5])\s*stars?.*?(\d[\d\s,\.\u00A0]*)\s*(reviews?|ratings?)/i);
    if (!m) {
      m = text.match(/(\d[\d\s,\.\u00A0]*)\s*(reviews?|ratings?).*?([1-5])\s*stars?/i);
      if (!m) return null;
      const star = Number(m[3]);
      const count = Number(m[1].replace(/[^\d]/g, ""));
      if (!Number.isFinite(star) || !Number.isFinite(count) || count < 0) return null;
      return { star, count };
    }

    const star = Number(m[1]);
    const count = Number(m[2].replace(/[^\d]/g, ""));
    if (!Number.isFinite(star) || !Number.isFinite(count) || count < 0) return null;
    return { star, count };
  }

  function collectHistogramCounts(anchorNode) {
    if (!anchorNode) return null;

    const panel = anchorNode.closest('div[role="main"]') || document.body;
    if (!panel) return null;

    const labels = panel.querySelectorAll("[aria-label*='star' i]");
    const countsByStar = new Map();

    for (const el of labels) {
      const parsed = parseHistogramLabel(el.getAttribute("aria-label"));
      if (!parsed) continue;
      const prev = countsByStar.get(parsed.star) || 0;
      if (parsed.count > prev) countsByStar.set(parsed.star, parsed.count);
    }

    if (countsByStar.size !== 5) return null;
    return countsByStar;
  }

  function varianceFromHistogram(countsByStar, expectedTotal) {
    let n = 0;
    let weightedSum = 0;

    for (let star = 1; star <= 5; star += 1) {
      const c = countsByStar.get(star);
      if (!Number.isFinite(c)) return null;
      n += c;
      weightedSum += star * c;
    }

    if (n < 2) return null;

    if (Number.isFinite(expectedTotal) && expectedTotal > 0) {
      const mismatch = Math.abs(n - expectedTotal) / expectedTotal;
      if (mismatch > 0.1) return null;
    }

    const mean = weightedSum / n;
    let ss = 0;

    for (let star = 1; star <= 5; star += 1) {
      const c = countsByStar.get(star) || 0;
      const delta = star - mean;
      ss += c * delta * delta;
    }

    const sampleVariance = ss / (n - 1);
    if (!Number.isFinite(sampleVariance) || sampleVariance < 0) return null;

    return { variance: sampleVariance, n };
  }

  function extractStarStats(data) {
    const histogram = collectHistogramCounts(data.anchorNode);
    if (!histogram) return null;

    const stats = varianceFromHistogram(histogram, data.count);
    if (!stats) return null;

    return stats;
  }

  function inferPlaceName() {
    const h1 = document.querySelector("h1");
    return normalizeSpaces(h1 ? h1.textContent || "" : "");
  }

  function inferAddressText() {
    const addressEl = document.querySelector('button[data-item-id*="address" i], [data-item-id*="address" i]');
    return normalizeSpaces(addressEl ? addressEl.textContent || "" : "");
  }

  function inferCategory(rowText) {
    const t = (rowText || "").toLowerCase();
    if (/hotel|lodging|resort|inn|hostel/.test(t)) return "hotel";
    if (/museum|attraction|landmark|observatory|tourist|monument|theater|theme park|plaza/.test(t)) return "attraction";
    if (/restaurant|cafe|coffee|bar|bakery|diner|eatery|food/.test(t)) return "restaurant";
    return "default";
  }

  function inferAreaKey(name, address) {
    const combined = `${name} ${address}`.toLowerCase();
    if (/new york|nyc|manhattan|brooklyn|queens|bronx|staten island|\bny\b/.test(combined)) {
      return "nyc";
    }
    return "default";
  }

  function logistic(x) {
    return 1 / (1 + Math.exp(-x));
  }

  function estimateTouristness({ name, address, category }) {
    const combined = `${name} ${address}`.toLowerCase();
    const nearAttraction = /times square|central park|empire state|broadway|rockefeller|statue of liberty|brooklyn bridge/.test(combined) ? 1 : 0;
    const transitHub = /station|terminal|airport|penn|grand central|port authority/.test(combined) ? 1 : 0;
    const touristyCategory = category === "attraction" ? 1 : 0;
    const hotelDensity = category === "hotel" ? 1 : 0;

    const z = -0.8 + 1.2 * nearAttraction + 0.9 * hotelDensity + 0.7 * transitHub + 0.8 * touristyCategory;
    return clamp(logistic(z), 0, 1);
  }

  function getPrior(areaKey, category) {
    const area = PRIOR_TABLE[areaKey] || PRIOR_TABLE.default;
    const prior = area[category] || area.default || PRIOR_TABLE.default.default;
    return prior;
  }

  function mixedPrior(localPrior, visitorPrior, touristness) {
    const t = clamp(touristness, 0, 1);
    const mu0 = (1 - t) * localPrior.mu + t * visitorPrior.mu;
    const tau2 = Math.max(0.001, (1 - t) * (1 - t) * localPrior.tau2 + t * t * visitorPrior.tau2);
    return { mu0, tau2 };
  }

  function posteriorNormalNormal(y, n, sigma2, mu0, tau2) {
    const obsVar = sigma2 / Math.max(1, n);
    const w = tau2 / (tau2 + obsVar);
    const mean = w * y + (1 - w) * mu0;
    const varPost = 1 / (1 / tau2 + n / sigma2);
    return { mean, varPost, w };
  }

  function computeIntervals(data) {
    const starStats = extractStarStats(data);
    const observedMargin = starStats
      ? normalHalfWidth(starStats.variance, starStats.n)
      : hoeffdingHalfWidth(data.count, ALPHA, 4);

    const name = inferPlaceName();
    const address = inferAddressText();
    const category = inferCategory(data.rowText);
    const areaKey = inferAreaKey(name, address);
    const touristness = estimateTouristness({ name, address, category });

    const priors = getPrior(areaKey, category);
    const mixed = mixedPrior(priors.local, priors.visitor, touristness);

    // If histogram variance is unavailable, use a conservative default variance.
    const sigma2 = starStats ? clamp(starStats.variance, 0.05, 2.5) : 1.2;
    const posterior = posteriorNormalNormal(data.rating, data.count, sigma2, mixed.mu0, mixed.tau2);

    const calibMean = clamp(posterior.mean, 1, 5);
    const calibHalf = Z_95 * Math.sqrt(Math.max(0.000001, posterior.varPost));

    return {
      observed: {
        margin: observedMargin,
        lower: clamp(data.rating - observedMargin, 1, 5),
        upper: clamp(data.rating + observedMargin, 1, 5),
        method: starStats ? "variance" : "hoeffding"
      },
      calibrated: {
        mean: calibMean,
        lower: clamp(calibMean - calibHalf, 1, 5),
        upper: clamp(calibMean + calibHalf, 1, 5)
      },
      context: {
        areaKey,
        category,
        touristness,
        weightObserved: posterior.w
      }
    };
  }

  function reliabilityLabel(count) {
    if (count < 30) return "very uncertain";
    if (count < 100) return "uncertain";
    if (count < 500) return "moderate confidence";
    return "high confidence";
  }

  function removeInline() {
    const existing = document.getElementById(INLINE_ID);
    if (existing) existing.remove();
  }

  function renderInline(data) {
    const { rating, count, anchorNode } = data;
    const intervals = computeIntervals(data);

    if (!anchorNode || !anchorNode.parentElement) {
      removeInline();
      return;
    }

    let chip = document.getElementById(INLINE_ID);
    if (!chip) {
      chip = document.createElement("span");
      chip.id = INLINE_ID;
      chip.className = "ru-inline";
    }

    chip.textContent = `Adj ${intervals.calibrated.mean.toFixed(2)} (CI ${intervals.calibrated.lower.toFixed(2)}-${intervals.calibrated.upper.toFixed(2)})`;
    chip.title = [
      `Observed ${rating.toFixed(1)} from ${count.toLocaleString()} reviews.`,
      `Observed CI ${intervals.observed.lower.toFixed(2)}-${intervals.observed.upper.toFixed(2)} (${intervals.observed.method}).`,
      `Calibrated CI ${intervals.calibrated.lower.toFixed(2)}-${intervals.calibrated.upper.toFixed(2)}.`,
      `Touristness ${intervals.context.touristness.toFixed(2)}, category ${intervals.context.category}, area ${intervals.context.areaKey}.`,
      `Observed weight ${intervals.context.weightObserved.toFixed(2)} (${reliabilityLabel(count)}).`
    ].join(" ");

    if (chip.parentElement !== anchorNode.parentElement || chip.previousElementSibling !== anchorNode) {
      anchorNode.insertAdjacentElement("afterend", chip);
    }
  }

  function update() {
    const data = findReviewDataFromHeaderRow();
    if (!data) {
      removeInline();
      return;
    }

    renderInline(data);
  }

  function scheduleUpdate() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      update();
    }, UPDATE_DEBOUNCE_MS);
  }

  function start() {
    if (!document.body) return;

    const observer = new MutationObserver(() => {
      scheduleUpdate();
    });

    observer.observe(document.body, { childList: true, subtree: true });

    update();

    setInterval(() => {
      if (location.href !== lastUrl) {
        lastUrl = location.href;
        scheduleUpdate();
      }
    }, 1000);

    setInterval(scheduleUpdate, 10000);
  }

  start();
})();
