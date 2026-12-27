# letusbull bot

Tells you when to buy, hold, sell or wait on Polymarket's 5-minute and 15-minute Bitcoin rounds, with a TradingView chart, the reasons, and an honest record.
It paper trades only. It cannot place real orders.

## Run it

**In a browser or on a phone.** Open `index.html`, from GitHub Pages or straight from your device. The whole bot is in that one file. It only records while the tab is open.

**On a computer, around the clock.** Needs [Node 22 or newer](https://nodejs.org). Nothing else to install.

    node bot.js

Then open http://localhost:8080. The record is saved in `record.json`, and recording continues when the page is closed.

## What each call means

| Call | When it fires | What to do |
|---|---|---|
| **Up/Down call** | Once a round, when one side holds 65% | Says who should win. Not a reason to buy |
| **Strong call** | 5m: 93% or more, and the bot agrees on its own. 15m: 80% or more | Buy at the shown price or less, hold to the finish |
| **Early call** | 15m only, at 50¢ to 85¢, when the price is 5¢ or more below the bot's own estimate | Buy, but sell if it falls to 50¢ |
| **Long shot** (practice) | Below 50¢ and 10¢ or more too cheap | Nothing. The bot tracks it to see if it ever works |
| **Scalp** (practice) | Bitcoin jumps and Polymarket has not reacted yet | Nothing. Same reason |

Every signal must hold for 3 seconds. Paper orders fill 2 seconds later against the real order book, and never above the shown limit.

## How it works out the chance

1. These rounds settle on a 60-second Chainlink average, not the last price. The bot compares Bitcoin with the price to beat, then works out how likely that lead is to survive, given the time left, recent volatility and how much of the final average is already fixed.
2. Polymarket's own price is a strong forecast, so it is blended in. The blend re-learns from the live record after 100 rounds.

Buying pressure, EMA, RSI and momentum are on the page for context. They did not make the calls more accurate when tested, so they do not change them.

## What the backtest found

Every round from December 14 to 27, 2026, replayed second by second from real Polymarket trades: 3,736 five-minute and 1,246 fifteen-minute. "Made money" and "per trade" are after fees.

| | Trades | Average price | Made money | Per trade |
|---|---|---|---|---|
| 5m Strong | 1,818 | 95.7¢ | 97.1% | +1.3% ± 0.8 |
| 15m Strong | 1,243 | 82.9¢ | 85.0% | +1.6% ± 2.4 |
| 15m Early | 757 | 64.1¢ | 40.7% | +3.7% ± 2.7 |
| 5m Up/Down call, if you bought every one | 3,736 | 71.8¢ | 71.7% | −1.5% ± 2.0 |
| 15m Up/Down call, if you bought every one | 1,246 | 68.4¢ | 69.4% | −0.1% ± 3.7 |
| 5m Long shot | 853 | 22.2¢ | 18.5% | −13.6% ± 17.9 |
| 15m Long shot | 290 | 23.3¢ | 26.9% | +16.7% ± 28.1 |
| 5m Scalp | 56 | 52.9¢ | 50.0% | −4.5% ± 5.6 |
| 15m Scalp | 44 | 51.1¢ | 72.7% | +3.3% ± 5.9 |

**This is promising, not proof.** The rules were picked by trying many ideas on these same two weeks, which makes any result look better than it is. The margins are thin: one lost 5m Strong call wipes out about 20 wins. Real orders may also fill at worse prices than past trades suggest.

Do not use real money unless the dashboard shows 200 or more finished buys over at least 14 days and calls the result positive after fees.

Check it yourself:

    node backtest.js 5m 7
    node backtest.js 15m 13

The test uses Binance prices, while the live bot uses Coinbase.

## Files

| File | What it does |
|---|---|
| `index.html` | The whole bot in one file. Made by `node build.js`, so don't edit it by hand |
| `engine.js` | Prices, probability, the buying rules and paper trading |
| `bot.html` | The dashboard's source |
| `chart-lib.js` | [TradingView Lightweight Charts](https://github.com/tradingview/lightweight-charts) 4.2.3, Apache 2.0 license |
| `bot.js` | Runs the engine and serves the dashboard |
| `backtest.js` | Replays real past rounds with the same rules |
| `*.test.js`, `sim.js` | Tests. Run with `node --test` |
| `v8.html` | The older v8 page, unchanged. It also covers Kalshi |
