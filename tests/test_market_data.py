import unittest
import os
from datetime import date, datetime, timedelta, timezone
from unittest.mock import patch
from zoneinfo import ZoneInfo

import pandas as pd

from market_data import MarketDataRouter, NasdaqHistoricalProvider, ProviderError, YahooChartProvider


class MarketDataTests(unittest.TestCase):
    def test_yahoo_chart_parses_adjusted_close(self):
        payload = {"chart": {"result": [{"timestamp": [1704067200, 1704153600], "indicators": {"quote": [{"close": [100, 101]}], "adjclose": [{"adjclose": [99, 100]}]}}]}}
        response = unittest.mock.Mock(status_code=200)
        response.json.return_value = payload
        response.raise_for_status.return_value = None
        with patch("market_data.requests.get", return_value=response):
            series = YahooChartProvider().fetch("QQQ", date(2024, 1, 1), date(2024, 1, 3))
        self.assertEqual(series.iloc[0], 99)

    def test_yahoo_drops_incomplete_new_york_trading_day(self):
        now = datetime.now(timezone.utc)
        today_ny = now.astimezone(ZoneInfo("America/New_York")).date()
        today_timestamp = int(datetime.combine(today_ny, datetime.min.time(), tzinfo=ZoneInfo("America/New_York")).timestamp())
        yesterday_timestamp = today_timestamp - 86400
        payload = {
            "chart": {
                "result": [{
                    "timestamp": [yesterday_timestamp, today_timestamp],
                    "meta": {"currentTradingPeriod": {"regular": {"end": int(now.timestamp()) + 3600}}},
                    "indicators": {
                        "quote": [{"close": [100, 101]}],
                        "adjclose": [{"adjclose": [100, 101]}],
                    },
                }]
            }
        }
        response = unittest.mock.Mock(status_code=200)
        response.json.return_value = payload
        response.raise_for_status.return_value = None
        with patch("market_data.requests.get", return_value=response):
            series = YahooChartProvider().fetch("QQQ", today_ny - timedelta(days=2), today_ny)
        metadata_day = datetime.fromtimestamp(int(now.timestamp()) + 3600, tz=timezone.utc).astimezone(ZoneInfo("America/New_York")).date()
        if metadata_day != today_ny or datetime.now(timezone.utc).timestamp() >= int(now.timestamp()) + 3600 + 60:
            self.assertIn(today_ny.isoformat(), series.index.strftime("%Y-%m-%d"))
        else:
            self.assertNotIn(today_ny.isoformat(), series.index.strftime("%Y-%m-%d"))
            self.assertEqual(series.iloc[-1], 100)

    def test_yahoo_keeps_current_day_after_regular_close(self):
        now = datetime.now(timezone.utc)
        today_ny = now.astimezone(ZoneInfo("America/New_York")).date()
        today_timestamp = int(datetime.combine(today_ny, datetime.min.time(), tzinfo=ZoneInfo("America/New_York")).timestamp())
        payload = {
            "chart": {
                "result": [{
                    "timestamp": [today_timestamp],
                    "meta": {"currentTradingPeriod": {"regular": {"end": int(now.timestamp()) - 120}}},
                    "indicators": {
                        "quote": [{"close": [101]}],
                        "adjclose": [{"adjclose": [101]}],
                    },
                }]
            }
        }
        response = unittest.mock.Mock(status_code=200)
        response.json.return_value = payload
        response.raise_for_status.return_value = None
        with patch("market_data.requests.get", return_value=response):
            series = YahooChartProvider().fetch("QQQ", today_ny - timedelta(days=1), today_ny)
        self.assertIn(today_ny.isoformat(), series.index.strftime("%Y-%m-%d"))
        self.assertEqual(series.iloc[-1], 101)

    def test_yahoo_keeps_prior_close_when_metadata_points_to_next_session(self):
        now = datetime.now(timezone.utc)
        today_ny = now.astimezone(ZoneInfo("America/New_York")).date()
        today_timestamp = int(datetime.combine(today_ny, datetime.min.time(), tzinfo=ZoneInfo("America/New_York")).timestamp())
        next_session_end = int(datetime.combine(today_ny + timedelta(days=1), datetime.min.time(), tzinfo=ZoneInfo("America/New_York")).timestamp()) + 16 * 3600
        payload = {
            "chart": {
                "result": [{
                    "timestamp": [today_timestamp],
                    "meta": {"currentTradingPeriod": {"regular": {"end": next_session_end}}},
                    "indicators": {
                        "quote": [{"close": [102]}],
                        "adjclose": [{"adjclose": [102]}],
                    },
                }]
            }
        }
        response = unittest.mock.Mock(status_code=200)
        response.json.return_value = payload
        response.raise_for_status.return_value = None
        with patch("market_data.requests.get", return_value=response):
            series = YahooChartProvider().fetch("QQQ", today_ny - timedelta(days=1), today_ny)
        self.assertIn(today_ny.isoformat(), series.index.strftime("%Y-%m-%d"))
        self.assertEqual(series.iloc[-1], 102)

    def test_router_falls_back_as_a_consistent_snapshot(self):
        router = MarketDataRouter()
        class First:
            name = "first"
            def fetch(self, ticker, start, end):
                if ticker == "QQQ":
                    raise ProviderError("rate limited")
                return pd.Series({"2024-01-01": 100.0, "2024-01-02": 101.0, "2024-01-03": 102.0, "2024-01-04": 103.0, "2024-01-05": 104.0, "2024-01-06": 105.0, "2024-01-07": 106.0, "2024-01-08": 107.0, "2024-01-09": 108.0, "2024-01-10": 109.0, "2024-01-11": 110.0, "2024-01-12": 111.0, "2024-01-13": 112.0, "2024-01-14": 113.0, "2024-01-15": 114.0, "2024-01-16": 115.0, "2024-01-17": 116.0, "2024-01-18": 117.0, "2024-01-19": 118.0, "2024-01-20": 119.0, "2024-01-21": 120.0, "2024-01-22": 121.0, "2024-01-23": 122.0, "2024-01-24": 123.0, "2024-01-25": 124.0, "2024-01-26": 125.0, "2024-01-27": 126.0, "2024-01-28": 127.0, "2024-01-29": 128.0, "2024-01-30": 129.0, "2024-01-31": 130.0, "2024-02-01": 131.0, "2024-02-02": 132.0, "2024-02-03": 133.0, "2024-02-04": 134.0, "2024-02-05": 135.0, "2024-02-06": 136.0, "2024-02-07": 137.0, "2024-02-08": 138.0, "2024-02-09": 139.0, "2024-02-10": 140.0})
        class Second(First):
            name = "second"
            def fetch(self, ticker, start, end):
                return super().fetch("VTV", start, end) if ticker == "VTV" else pd.Series({
                    "2024-01-01": 100.0, "2024-01-02": 101.0, "2024-01-03": 102.0,
                    "2024-01-04": 103.0, "2024-01-05": 104.0, "2024-01-06": 105.0,
                    "2024-01-07": 106.0, "2024-01-08": 107.0, "2024-01-09": 108.0,
                    "2024-01-10": 109.0, "2024-01-11": 110.0, "2024-01-12": 111.0,
                    "2024-01-13": 112.0, "2024-01-14": 113.0, "2024-01-15": 114.0,
                    "2024-01-16": 115.0, "2024-01-17": 116.0, "2024-01-18": 117.0,
                    "2024-01-19": 118.0, "2024-01-20": 119.0, "2024-01-21": 120.0,
                    "2024-01-22": 121.0, "2024-01-23": 122.0, "2024-01-24": 123.0,
                    "2024-01-25": 124.0, "2024-01-26": 125.0, "2024-01-27": 126.0,
                    "2024-01-28": 127.0, "2024-01-29": 128.0, "2024-01-30": 129.0,
                    "2024-01-31": 130.0, "2024-02-01": 131.0, "2024-02-02": 132.0,
                    "2024-02-03": 133.0, "2024-02-04": 134.0, "2024-02-05": 135.0,
                    "2024-02-06": 136.0, "2024-02-07": 137.0, "2024-02-08": 138.0,
                    "2024-02-09": 139.0, "2024-02-10": 140.0,
                })
        router.providers = [First(), Second()]
        snapshot = router.snapshot(tickers=("QQQ", "VTV"), years=1)
        self.assertEqual(snapshot.source, "QQQ:second, VTV:second")

    def test_nasdaq_historical_parses_public_json(self):
        payload = {"data": {"tradesTable": {"rows": [
            {"date": "01/03/2024", "close": "101.25", "volume": "1,000"},
            {"date": "01/02/2024", "close": "$100.50", "volume": "900"},
        ]}}}
        response = unittest.mock.Mock(status_code=200)
        response.json.return_value = payload
        response.raise_for_status.return_value = None
        with patch("market_data.requests.get", return_value=response):
            series = NasdaqHistoricalProvider().fetch("QQQ", date(2024, 1, 1), date(2024, 1, 5))
        self.assertEqual(series.index[0].strftime("%Y-%m-%d"), "2024-01-02")
        self.assertAlmostEqual(series.iloc[0], 100.50)

    def test_default_providers_do_not_require_keys(self):
        with patch.dict(os.environ, {}, clear=True):
            names = [provider.name for provider in MarketDataRouter._make_providers()]
        self.assertEqual(names, ["yahoo_chart", "nasdaq_historical"])


if __name__ == "__main__":
    unittest.main()
