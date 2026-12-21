import { mockChartProvider } from "./mockChartProvider";
import type {
  ChartPairInput,
  ChartTimeframe,
  PairChartCandle,
  PairChartProvider
} from "./types";
import {
  fetchJsonWithTimeout,
  readArray,
  readRecord
} from "../responseValidation";

const GECKOTERMINAL_API_BASE = "https://api.geckoterminal.com/api/v2";
const BASE_NETWORK = "base";
const CANDLE_LIMIT = 96;
const REVALIDATE_SECONDS = 60;
const REQUEST_TIMEOUT_MS = 8_000;

export const geckoTerminalChartProvider: PairChartProvider = {
  name: "GeckoTerminal OHLCV read-only",
  readOnly: true,
  getPairChart: async (pair) => {
    const pairAddress = getValidPairAddress(pair);

    if (!pairAddress) {
      return fallback(pair, "Pair address is unavailable.");
    }

    try {
      const timeframe = getTimeframeConfig(pair.timeframe);
      const payload = await fetchJsonWithTimeout(
        `${GECKOTERMINAL_API_BASE}/networks/${BASE_NETWORK}/pools/${pairAddress}/ohlcv/${timeframe.path}?aggregate=${timeframe.aggregate}&limit=${CANDLE_LIMIT}&currency=usd&token=base`,
        {
          headers: { accept: "application/json" },
          next: { revalidate: REVALIDATE_SECONDS }
        },
        REQUEST_TIMEOUT_MS
      );

      if (!payload) {
        return fallback(pair, "GeckoTerminal OHLCV request failed.");
      }

      const candles = parseGeckoTerminalOhlcvResponse(payload);

      if (candles.length === 0) {
        return fallback(pair, "GeckoTerminal returned no OHLCV candles.");
      }

      return {
        source: "geckoterminal",
        label: "OHLCV read-only \u00b7 cached chart",
        updatedAt: new Date().toISOString(),
        candles
      };
    } catch {
      return fallback(pair, "GeckoTerminal OHLCV request failed.");
    }
  }
};

function getTimeframeConfig(timeframe: ChartTimeframe | undefined) {
  switch (timeframe) {
    case "15m":
      return { path: "minute", aggregate: 15 };
    case "4h":
      return { path: "hour", aggregate: 4 };
    case "1d":
      return { path: "day", aggregate: 1 };
    case "1h":
    default:
      return { path: "hour", aggregate: 1 };
  }
}

export function parseGeckoTerminalOhlcvResponse(payload: unknown): PairChartCandle[] {
  const response = readRecord(payload);
  const data = readRecord(response?.data);
  const attributes = readRecord(data?.attributes);
  return normalizeOhlcvList(readArray(attributes?.ohlcv_list));
}

async function fallback(pair: ChartPairInput, unavailableReason: string) {
  const result = await mockChartProvider.getPairChart(pair);

  return {
    ...result,
    unavailableReason
  };
}

function normalizeOhlcvList(ohlcvList: unknown[]): PairChartCandle[] {
  // Repeated snapshots must neither extend the chart nor double-count volume.
  const nowSeconds = Math.floor(Date.now() / 1000);
  const candles = new Map<number, PairChartCandle>();
  for (const row of ohlcvList) {
    const candle = normalizeOhlcvRow(row);
    if (!candle || candle.timestamp > nowSeconds + 60) continue;

    const previous = candles.get(candle.timestamp);
    if (!previous || preferSnapshot(candle, previous)) {
      candles.set(candle.timestamp, candle);
    }
  }
  return Array.from(candles.values()).sort((a, b) => a.timestamp - b.timestamp);
}

// Prefer the snapshot with the greatest cumulative volume. Resolve ties
// consistently even when an upstream cache changes the order of the rows.
function preferSnapshot(a: PairChartCandle, b: PairChartCandle): boolean {
  if (a.volume !== b.volume) return a.volume > b.volume;
  if (a.high !== b.high) return a.high > b.high;
  if (a.low !== b.low) return a.low < b.low;
  if (a.open !== b.open) return a.open > b.open;
  return a.close > b.close;
}

function normalizeOhlcvRow(row: unknown): PairChartCandle | undefined {
  if (!Array.isArray(row) || row.length < 6) {
    return undefined;
  }

  const timestamp = toNumber(row[0]);
  const open = toNumber(row[1]);
  const high = toNumber(row[2]);
  const low = toNumber(row[3]);
  const close = toNumber(row[4]);
  const volume = toNumber(row[5]);

  if (
    !Number.isSafeInteger(timestamp) ||
    timestamp <= 0 ||
    low <= 0 ||
    high < Math.max(open, close) ||
    low > Math.min(open, close)
  ) {
    return undefined;
  }

  return {
    timestamp,
    open,
    high,
    low,
    close,
    volume: Math.max(0, volume)
  };
}

function getValidPairAddress(pair: ChartPairInput) {
  const address = pair.pairAddress ?? pair.id;

  if (!/^0x[a-fA-F0-9]{40}$/.test(address)) {
    return undefined;
  }

  return address.toLowerCase();
}

function toNumber(value: unknown) {
  if (typeof value === "string") {
    const text = value.trim();
    // Reject partial numbers like "1.25usd" while accepting small quotes in
    // scientific notation. Invalid prices fail the range checks above.
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
      return 0;
    }
    value = Number(text);
  }

  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
