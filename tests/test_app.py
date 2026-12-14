import unittest
import pandas as pd
from unittest.mock import patch

import app as dashboard
from app import app
from market_data import MarketSnapshot


class DashboardApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        app.config.update(TESTING=True)
        cls._original_loader = __import__("app").load_snapshot
        dates = pd.date_range("2020-01-02", periods=120, freq="B")
        demo = pd.DataFrame({ticker: 100.0 for ticker in ("QQQ", "CGDV", "VTV", "SCHD")}, index=dates)
        demo.loc[dates[40:], "QQQ"] = 105.0
        app_module = __import__("app")
        snapshot = MarketSnapshot(demo, "test_provider", "2026-09-29T00:00:00+00:00", {})
        app_module.load_snapshot = lambda: (demo, "test_provider", snapshot)
        cls.client = app.test_client()

    @classmethod
    def tearDownClass(cls):
        __import__("app").load_snapshot = cls._original_loader

    def test_overview_contract(self):
        response = self.client.get("/api/overview")
        self.assertEqual(response.status_code, 200)
        body = response.get_json()
        self.assertIn(body["state"], {"growth", "defensive", "transition"})
        self.assertEqual(set(item["ticker"] for item in body["pairs"]), {"CGDV", "VTV", "SCHD"})
        self.assertEqual(body["threshold"], 0.015)
        self.assertEqual(body["confirm_days"], 2)
        self.assertIn("absolute_guard", body)
        self.assertIn("absolute_guard_events", body)
        self.assertEqual(body["absolute_guard"]["window"], 15)
        self.assertEqual(body["absolute_guard"]["reentry_confirmation_days"], 3)
        self.assertIn("allows_qqq", body["absolute_guard"])

    def test_parameterized_endpoints(self):
        response = self.client.get("/api/signals?lookback=35&threshold=0.015&confirm_days=2")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["lookback"], 35)

        response = self.client.get("/api/backtest?lookback=35")
        self.assertEqual(response.status_code, 200)
        body = response.get_json()
        self.assertGreater(len(body["points"]), 0)
        self.assertIn("max_drawdown", body)
        self.assertEqual(body["trading_days"], len(body["points"]))
        self.assertEqual(body["period_start"], "2020-02-20")
        self.assertEqual(body["period_end"], "2020-06-17")
        self.assertEqual(body["minimum_assets"], 3)
        self.assertEqual(body["absolute_filter_type"], "rolling_high_drawdown")
        self.assertEqual(body["absolute_filter_window"], 15)
        self.assertEqual(body["absolute_filter_threshold"], 0.08)
        self.assertEqual(body["exit_confirmation_days"], 1)
        self.assertEqual(body["reentry_confirmation_days"], 3)
        self.assertIn("filter_changes", body)
        self.assertIn("signal_only", body["points"][0])
        self.assertIn("benchmark_max_drawdown", body)

    def test_signal_history_does_not_render_unconfirmed_return_as_new_direction(self):
        dates = pd.date_range("2026-07-01", periods=6, freq="B")
        metrics = pd.DataFrame(
            {
                "available_assets_30": 3,
                "state_30": ["growth", "growth", "transition", "growth", "transition", "defensive"],
                "consensus_30": [1.0, 1.0, -1.0, -0.666667, -1.0, -1.0],
                "risk_on_votes_30": [3, 3, 0, 0, 0, 0],
                "risk_off_votes_30": [0, 0, 3, 2, 3, 3],
            },
            index=dates,
        )
        result = dashboard.build_signals(lookback=30, prices=pd.DataFrame(index=dates), metrics=metrics)
        self.assertEqual([row["date"] for row in result["signals"]], [
            dates[0].strftime("%Y-%m-%d"),
            dates[2].strftime("%Y-%m-%d"),
            dates[4].strftime("%Y-%m-%d"),
            dates[5].strftime("%Y-%m-%d"),
        ])
        self.assertEqual(result["signals"][2]["state"], "transition")
        self.assertEqual(result["signals"][3]["state"], "defensive")

    def test_dashboard_aggregates_research_modules(self):
        response = self.client.get("/api/dashboard?lookback=30&threshold=0.015&confirm_days=2")
        self.assertEqual(response.status_code, 200)
        body = response.get_json()
        self.assertEqual(set(body), {"overview", "pairs", "signals", "backtest", "health"})
        self.assertIn("absolute_guard", body["overview"])
        self.assertTrue(body["health"]["available"])
        self.assertGreater(len(body["pairs"]["points"]), 0)
        self.assertGreater(len(body["backtest"]["points"]), 0)
        self.assertEqual(body["backtest"]["trading_days"], len(body["backtest"]["points"]))

    def test_absolute_drawdown_guard_reduces_exposure_after_break(self):
        dates = pd.date_range("2020-01-02", periods=260, freq="B")
        prices = pd.DataFrame({ticker: 100.0 for ticker in ("QQQ", "CGDV", "VTV", "SCHD")}, index=dates)
        prices.loc[dates[200:230], "QQQ"] = 150.0
        prices.loc[dates[230:], "QQQ"] = 50.0
        metrics = pd.DataFrame({"state_30": "growth"}, index=dates)
        result = dashboard.build_backtest(lookback=30, prices=prices, metrics=metrics)
        self.assertEqual(result["absolute_filter_window"], 15)
        self.assertEqual(result["absolute_filter_threshold"], 0.08)
        self.assertLess(result["strategy_exposure"], result["signal_only_exposure"])
        self.assertEqual(result["period_start"], dates[30].strftime("%Y-%m-%d"))

    def test_absolute_guard_exits_on_first_failed_close_and_reenters_after_three(self):
        dates = pd.date_range("2020-01-02", periods=45, freq="B")
        prices = pd.DataFrame({ticker: 100.0 for ticker in ("QQQ", "CGDV", "VTV", "SCHD")}, index=dates)
        prices.loc[dates[20], "QQQ"] = 90.0
        prices.loc[dates[21:24], "QQQ"] = 100.0
        guard = dashboard._absolute_guard_series(
            prices,
            window=15,
            drawdown_threshold=0.08,
            reentry_confirmation_days=3,
        )
        self.assertTrue(bool(guard.loc[dates[19]]))
        self.assertFalse(bool(guard.loc[dates[20]]))
        self.assertFalse(bool(guard.loc[dates[22]]))
        self.assertTrue(bool(guard.loc[dates[23]]))

    def test_absolute_guard_is_applied_on_the_next_trading_day(self):
        dates = pd.date_range("2020-01-02", periods=80, freq="B")
        prices = pd.DataFrame({ticker: 100.0 for ticker in ("QQQ", "CGDV", "VTV", "SCHD")}, index=dates)
        prices.loc[dates[35]:, "QQQ"] = 90.0
        metrics = pd.DataFrame({"state_30": "growth"}, index=dates)
        result = dashboard.build_backtest(lookback=30, prices=prices, metrics=metrics)
        points = {row["date"]: row["strategy"] for row in result["points"]}
        failed_close = dates[35].strftime("%Y-%m-%d")
        next_day = dates[36].strftime("%Y-%m-%d")
        self.assertLess(points[failed_close], 100.0)
        self.assertAlmostEqual(points[next_day], points[failed_close], places=6)

    def test_absolute_guard_details_require_three_closes_and_keep_relative_state(self):
        dates = pd.date_range("2020-01-02", periods=45, freq="B")
        prices = pd.DataFrame({ticker: 100.0 for ticker in ("QQQ", "CGDV", "VTV", "SCHD")}, index=dates)
        prices.loc[dates[20], "QQQ"] = 90.0
        prices.loc[dates[21:24], "QQQ"] = 100.0
        states = pd.Series("growth", index=dates)
        details = dashboard._absolute_guard_details(prices, states)
        events = details["events"]
        self.assertEqual([event["type"] for event in events], ["triggered", "recovered"])
        self.assertEqual(events[0]["relative_state"], "growth")
        self.assertTrue(events[0]["notifiable"])
        self.assertEqual(events[1]["date"], dates[23].strftime("%Y-%m-%d"))
        self.assertEqual(events[1]["recovery_streak"], 3)
        self.assertEqual(events[1]["relative_exposure"], 1.0)
        self.assertFalse(bool(details["guard"].loc[dates[22]]))
        self.assertTrue(bool(details["guard"].loc[dates[23]]))

    def test_absolute_guard_trigger_in_defensive_state_is_not_marked_for_alert(self):
        dates = pd.date_range("2020-01-02", periods=45, freq="B")
        prices = pd.DataFrame({ticker: 100.0 for ticker in ("QQQ", "CGDV", "VTV", "SCHD")}, index=dates)
        prices.loc[dates[20], "QQQ"] = 90.0
        states = pd.Series("defensive", index=dates)
        details = dashboard._absolute_guard_details(prices, states)
        self.assertEqual(details["events"][0]["type"], "triggered")
        self.assertFalse(details["events"][0]["notifiable"])

    def test_static_dashboard_is_served(self):
        response = self.client.get("/")
        self.assertEqual(response.status_code, 200)
        self.assertIn("Pair Compass", response.get_data(as_text=True))
        response.close()

    def test_invalid_parameters_return_400(self):
        response = self.client.get("/api/overview?lookback=10")
        self.assertEqual(response.status_code, 400)
        response = self.client.get("/api/overview?threshold=not-a-number")
        self.assertEqual(response.status_code, 400)

    def test_unavailable_realtime_data_returns_503(self):
        empty = MarketSnapshot(pd.DataFrame(), "unavailable", "2026-09-14T00:00:00+00:00", {"QQQ": ["provider unavailable"]})
        with patch.object(dashboard, "load_snapshot", side_effect=dashboard.MarketDataError("行情服务暂时不可用")):
            response = self.client.get("/api/overview")
            self.assertEqual(response.status_code, 503)
            self.assertEqual(response.get_json()["code"], "market_data_unavailable")
        with patch.object(dashboard.router, "snapshot", return_value=empty):
            health = self.client.get("/api/data-health").get_json()
            self.assertFalse(health["available"])


if __name__ == "__main__":
    unittest.main()
