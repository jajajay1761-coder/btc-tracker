# letusbull bot

Up/Down calls for Polymarket's 5-minute and 15-minute Bitcoin rounds, with the reasons, live charts and an honest record.
It paper trades only. It cannot place real orders.

## Run it

**On a computer, around the clock (best).** Needs [Node 22 or newer](https://nodejs.org). Nothing else to install.

    node bot.js

Then open http://localhost:8080. The record is saved in `record.json`, and recording continues when the page is closed.

**In a browser or on a phone.** Open `index.html`, from GitHub Pages or straight from your computer. The whole bot is in that one file, but it only records while the tab is open.

## How it decides

1. **Chance of Up.** These rounds settle on a 60-second Chainlink average, not the last price. The bot compares Bitcoin with the price to beat, then works out how likely that lead is to survive given the time left, recent volatility and how much of the final average is already fixed.
2. **Blend with the market.** Polymarket's price is a strong forecast, so the bot mixes it in. The mix started from the backtest below and re-learns from the bot's own record after 100 rounds.
3. **Worth buying?** Only if the chance beats the price plus the fee by at least 3¢ a share, for 3 seconds in a row, with a sane spread. Paper orders fill 2 seconds later against the real order book.

EMA, RSI and momentum are left out on purpose. In the older `v8.html` backtest they called direction about as well as a coin flip.

## What the backtest found

13 days of real rounds, December 14 to 27, 2026: 3,744 five-minute and 1,248 fifteen-minute.

| | 5m | 15m |
|---|---|---|
| Up/Down call right when locked in | 79% (2 min left) | 81% (5 min left) |
| What the bot claimed | 79% | 80% |
| The market's own price, same moment | 80% | 80% |
| Rounds a 60-second average settles correctly | 98.4% | 99.2% |
| Rounds the last price settles correctly | 87.2% | 93.1% |

**No profitable edge was found.** Being right 79% of the time earns nothing when the winning side already costs about 79¢ plus a fee. On rounds it had not seen, the market forecast slightly better than the bot. Every buying rule either lost money or made too few trades to judge. That is why the bot rarely says "worth buying".

Do not use real money unless the dashboard shows 200 or more settled buys and calls the result positive after fees.

Check it yourself:

    node backtest.js 5m 7
    node backtest.js 15m 14

Limits of the test: it sees one market price per minute, assumes 1¢ of slippage, and uses Binance prices, while the live bot uses Coinbase.

## Files

| File | What it does |
|---|---|
| `engine.js` | Prices, probability, decisions and paper trading. Settings are at the top |
| `index.html` | The whole bot in one file. Made by `node build.js`, so don't edit it by hand |
| `bot.html` | The dashboard's source |
| `bot.js` | Runs the engine and serves the dashboard |
| `backtest.js` | Replays real past rounds |
| `*.test.js`, `sim.js` | Tests. Run with `node --test` |
| `v8.html` | The older v8 page, unchanged. It also covers Kalshi |
