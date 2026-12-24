import importlib.util
from pathlib import Path
import unittest
from unittest import mock
from urllib.error import HTTPError

spec = importlib.util.spec_from_file_location('mnd', Path(__file__).resolve().parents[1] / 'scripts/update_mnd_activity.py')
mnd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mnd)


class ReportParsingTests(unittest.TestCase):
    def report(self, body):
        return mnd.parse_report('<div class="maincontent"><p>中華民國115年9月16日0600時至115年9月17日0600時止。</p>' + body + '</div>', 'https://www.mnd.gov.tw/news/plaact/87777')

    def test_totals_and_combined_area_are_distinct(self):
        row = self.report('<p>偵獲共機19架次（逾越中線進入北部、西南及東部空域共17架次）、共艦8艘及公務船2艘。</p>')
        self.assertEqual((row['aircraft'], row['reportedAreaAircraft'], row['vessels'], row['officialShips']), (19, 17, 8, 2))
        self.assertEqual((row['periodStart'], row['date']), ('2026-09-16', '2026-09-17'))

    def test_explicit_none_is_zero_but_unreported_fields_are_null(self):
        row = self.report('<p>偵獲共艦5艘。上述期間未偵獲共機，故無提供航跡圖。</p>')
        self.assertEqual(row['aircraft'], 0)
        self.assertIsNone(row['officialShips'])
        self.assertIsNone(row['reportedAreaAircraft'])
        self.assertIsNone(row['imageUrl'])

    def test_area_count_without_total_prefix(self):
        row = self.report('<p>共機4架次（進入西南及東部空域2架次）、共艦6艘及公務船2艘。</p>')
        self.assertEqual(row['reportedAreaAircraft'], 2)

    def test_missing_and_inconsistent_counts_fail_closed(self):
        with self.assertRaises(ValueError):
            self.report('<p>網站維護中</p>')
        with self.assertRaises(ValueError):
            self.report('<p>共機2架（進入空域共3架）、共艦1艘</p>')

    def test_unmentioned_category_is_null_but_unreadable_count_fails(self):
        row = self.report('<p>偵獲共艦5艘及公務船1艘，持續在臺海周邊活動。中共空飄氣球計偵獲1顆。</p>')
        self.assertIsNone(row['aircraft'])
        self.assertEqual((row['vessels'], row['officialShips']), (5, 1))
        row = self.report('<p>偵獲共機3架次。</p>')
        self.assertEqual(row['aircraft'], 3)
        self.assertIsNone(row['vessels'])
        for body in ('共機若干架次、共艦5艘', '共機3架次、共艦若干', '公務船1艘'):
            with self.subTest(body=body), self.assertRaises(ValueError):
                self.report(f'<p>{body}</p>')

    def test_external_images_are_not_republished(self):
        row = self.report('<p>共機1架、共艦1艘</p><img src="https://example.com/tracker"><img src="/NewUpload/report.jpg">')
        self.assertEqual(row['imageUrl'], 'https://www.mnd.gov.tw/NewUpload/report.jpg')

    def test_common_era_year_fails_closed_instead_of_silent_era_shift(self):
        for start_year, end_year in [('2026', '2026'), ('2035', '2035'), ('2115', '2115'), ('115', '2026')]:
            with self.subTest(start_year=start_year, end_year=end_year), self.assertRaisesRegex(ValueError, 'Unsupported Minguo year'):
                mnd.parse_report(
                    f'<div class="maincontent"><p>{start_year}年12月9日6時至{end_year}年12月10日6時，共機5架次、共艦2艘次。</p></div>',
                    'https://www.mnd.gov.tw/news/plaact/87778')

    def test_period_can_span_minguo_years(self):
        row = mnd.parse_report(
            '<div class="maincontent"><p>99年12月31日6時至100年1月1日6時，共機5架次、共艦2艘次。</p></div>',
            'https://www.mnd.gov.tw/news/plaact/87778')
        self.assertEqual((row['periodStart'], row['date']), ('2010-12-31', '2011-01-01'))

    def test_reversed_period_dates_fail_closed(self):
        with self.assertRaises(ValueError):
            mnd.parse_report(
                '<div class="maincontent"><p>115年12月10日6時至115年12月9日6時，共機5架次、共艦2艘次。</p></div>',
                'https://www.mnd.gov.tw/news/plaact/87779')


class FetchTests(unittest.TestCase):
    def run_fetch(self, *outcomes):
        with mock.patch.object(mnd, 'urlopen', side_effect=outcomes) as opened, \
                mock.patch.object(mnd.time, 'sleep'), mock.patch('builtins.print'):
            try:
                return mnd.fetch('https://www.mnd.gov.tw/'), opened.call_count
            except Exception as error:
                return error, opened.call_count

    def test_transient_errors_are_retried_and_permanent_ones_are_not(self):
        def http(code):
            return HTTPError('https://www.mnd.gov.tw/', code, 'error', {}, None)
        ok = mock.MagicMock()
        ok.__enter__.return_value.read.return_value = '通報'.encode()
        self.assertEqual(self.run_fetch(http(403), TimeoutError(), ok), ('通報', 3))
        error, calls = self.run_fetch(http(403), http(403), http(403))
        self.assertEqual((error.code, calls), (403, 3))
        error, calls = self.run_fetch(http(404))
        self.assertEqual((error.code, calls), (404, 1))


if __name__ == '__main__':
    unittest.main()
