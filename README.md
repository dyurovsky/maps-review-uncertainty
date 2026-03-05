# Review Uncertainty for Google Maps

Chrome extension (Manifest V3) that estimates uncertainty in displayed Google ratings due to sample size.

## What it does
- Reads the visible average rating and review count for the current place on Google Maps.
- Calculates a conservative 95% confidence interval for the true average rating.
- Shows a floating card with:
  - observed rating
  - likely true range
  - uncertainty (`±` stars)
  - confidence label based on review count

## Math used
Ratings are bounded in `[1, 5]`. For sample size `n`, we use a Hoeffding-style bound:

`margin = 4 * sqrt(ln(2/alpha) / (2n))`, with `alpha = 0.05`.

Then:
- `lower = max(1, mean - margin)`
- `upper = min(5, mean + margin)`

This is intentionally conservative and does not assume a normal distribution.

## Install locally
1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select this folder.
4. Open a Google Maps place page and you should see the uncertainty card at bottom-right.

## Notes
- Google Maps DOM changes often; selectors may need updates over time.
- The extension currently targets `https://www.google.com/maps/*`.
