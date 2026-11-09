import os, sys, unittest
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from stats import mean, median, value_range


class Hidden(unittest.TestCase):
    def test_median_even(self):
        self.assertEqual(median([4, 1, 3, 2]), 2.5)
        self.assertEqual(median([10, 20]), 15)
        self.assertEqual(median([1, 2, 3, 4, 5, 6]), 3.5)

    def test_median_odd(self):
        self.assertEqual(median([7]), 7)
        self.assertEqual(median([3, 1, 2]), 2)

    def test_others_untouched(self):
        self.assertEqual(mean([2, 4]), 3)
        self.assertEqual(value_range([5, 1, 9]), 8)
        with self.assertRaises(ValueError):
            median([])
