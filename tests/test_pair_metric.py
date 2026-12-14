import unittest

import pandas as pd

from pair_metric import calculate_pair_metric


class PairMetricTests(unittest.TestCase):
    def make_prices(self):
        index = pd.date_range("2024-01-01", periods=80, freq="B")
        prices = pd.DataFrame(
            {"QQQ": 100.0, "CGDV": 100.0, "VTV": 100.0, "SCHD": 100.0},
            index=index,
        )
        prices.loc[index[30:], ["CGDV", "VTV", "SCHD"]] = 95.0
        prices.loc[index[65:], ["CGDV", "VTV", "SCHD"]] = 110.0
        return prices

    def test_relative_weakness_confirms_growth(self):
        result = calculate_pair_metric(
            self.make_prices(), lookbacks=(30,), threshold=0.02, min_assets=2, confirm_days=3
        )
        self.assertEqual(result.iloc[31]["state_30"], "transition")
        self.assertEqual(result.iloc[32]["state_30"], "growth")
        self.assertEqual(result.iloc[32]["risk_on_votes_30"], 3)
        self.assertAlmostEqual(result.iloc[32]["consensus_30"], 1.0)

    def test_relative_strength_confirms_defensive(self):
        result = calculate_pair_metric(
            self.make_prices(), lookbacks=(30,), threshold=0.02, min_assets=2, confirm_days=3
        )
        self.assertEqual(result.iloc[66]["state_30"], "transition")
        self.assertEqual(result.iloc[67]["state_30"], "defensive")
        self.assertEqual(result.iloc[67]["risk_off_votes_30"], 3)
        self.assertAlmostEqual(result.iloc[67]["consensus_30"], -1.0)

    def test_missing_history_is_not_fabricated(self):
        prices = self.make_prices()
        prices.loc[prices.index[:35], "CGDV"] = float("nan")
        result = calculate_pair_metric(prices, lookbacks=(30,), threshold=0.02, min_assets=2)
        self.assertTrue(pd.isna(result.iloc[30]["pair_CGDV_30"]))
        self.assertEqual(result.iloc[34]["available_assets_30"], 2)


if __name__ == "__main__":
    unittest.main()
