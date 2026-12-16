-- UniAuth migration 0002 — reference geography (regions and cities, same codes as UniBooks) and the school-registry version counter.
-- ON CONFLICT DO NOTHING keeps rows an admin has since edited.
INSERT INTO regions (code, name, translations, sort_order) VALUES
  ('TW', 'Taiwan', '{"zh-TW":{"name":"台灣"},"zh-HK":{"name":"台灣"},"en":{"name":"Taiwan"}}', 10),
  ('HK', 'Hong Kong', '{"zh-TW":{"name":"香港"},"zh-HK":{"name":"香港"},"en":{"name":"Hong Kong"}}', 20) ON CONFLICT DO NOTHING;

INSERT INTO cities (region_code, code, name, translations, sort_order) VALUES ('TW', 'TPE', 'Taipei City', '{"zh-TW":{"name":"臺北市"},"zh-HK":{"name":"台北市"}}', 1) ON CONFLICT DO NOTHING;
INSERT INTO cities (region_code, code, name, translations, sort_order) VALUES ('TW', 'NWT', 'New Taipei City', '{"zh-TW":{"name":"新北市"},"zh-HK":{"name":"新北市"}}', 2) ON CONFLICT DO NOTHING;
INSERT INTO cities (region_code, code, name, translations, sort_order) VALUES ('TW', 'KEE', 'Keelung City', '{"zh-TW":{"name":"基隆市"},"zh-HK":{"name":"基隆市"}}', 3) ON CONFLICT DO NOTHING;
INSERT INTO cities (region_code, code, name, translations, sort_order) VALUES ('TW', 'TAO', 'Taoyuan City', '{"zh-TW":{"name":"桃園市"},"zh-HK":{"name":"桃園市"}}', 4) ON CONFLICT DO NOTHING;
INSERT INTO cities (region_code, code, name, translations, sort_order) VALUES ('TW', 'HSZ', 'Hsinchu City', '{"zh-TW":{"name":"新竹市"},"zh-HK":{"name":"新竹市"}}', 5) ON CONFLICT DO NOTHING;
INSERT INTO cities (region_code, code, name, translations, sort_order) VALUES ('TW', 'HSQ', 'Hsinchu County', '{"zh-TW":{"name":"新竹縣"},"zh-HK":{"name":"新竹縣"}}', 6) ON CONFLICT DO NOTHING;
INSERT INTO cities (region_code, code, name, translations, sort_order) VALUES ('TW', 'MIA', 'Miaoli County', '{"zh-TW":{"name":"苗栗縣"},"zh-HK":{"name":"苗栗縣"}}', 7) ON CONFLICT DO NOTHING;
INSERT INTO cities (region_code, code, name, translations, sort_order) VALUES ('TW', 'TXG', 'Taichung City', '{"zh-TW":{"name":"臺中市"},"zh-HK":{"name":"台中市"}}', 8) ON CONFLICT DO NOTHING;
INSERT INTO cities (region_code, code, name, translations, sort_order) VALUES ('TW', 'CHA', 'Changhua County', '{"zh-TW":{"name":"彰化縣"},"zh-HK":{"name":"彰化縣"}}', 9) ON CONFLICT DO NOTHING;
INSERT INTO cities (region_code, code, name, translations, sort_order) VALUES ('TW', 'NAN', 'Nantou County', '{"zh-TW":{"name":"南投縣"},"zh-HK":{"name":"南投縣"}}', 10) ON CONFLICT DO NOTHING;
INSERT INTO cities (region_code, code, name, translations, sort_order) VALUES ('TW', 'YUN', 'Yunlin County', '{"zh-TW":{"name":"雲林縣"},"zh-HK":{"name":"雲林縣"}}', 11) ON CONFLICT DO NOTHING;
INSERT INTO cities (region_code, code, name, translations, sort_order) VALUES ('TW', 'CYI', 'Chiayi City', '{"zh-TW":{"name":"嘉義市"},"zh-HK":{"name":"嘉義市"}}', 12) ON CONFLICT DO NOTHING;
INSERT INTO cities (region_code, code, name, translations, sort_order) VALUES ('TW', 'CYQ', 'Chiayi County', '{"zh-TW":{"name":"嘉義縣"},"zh-HK":{"name":"嘉義縣"}}', 13) ON CONFLICT DO NOTHING;
INSERT INTO cities (region_code, code, name, translations, sort_order) VALUES ('TW', 'TNN', 'Tainan City', '{"zh-TW":{"name":"臺南市"},"zh-HK":{"name":"台南市"}}', 14) ON CONFLICT DO NOTHING;
INSERT INTO cities (region_code, code, name, translations, sort_order) VALUES ('TW', 'KHH', 'Kaohsiung City', '{"zh-TW":{"name":"高雄市"},"zh-HK":{"name":"高雄市"}}', 15) ON CONFLICT DO NOTHING;
INSERT INTO cities (region_code, code, name, translations, sort_order) VALUES ('TW', 'PIF', 'Pingtung County', '{"zh-TW":{"name":"屏東縣"},"zh-HK":{"name":"屏東縣"}}', 16) ON CONFLICT DO NOTHING;
INSERT INTO cities (region_code, code, name, translations, sort_order) VALUES ('TW', 'ILA', 'Yilan County', '{"zh-TW":{"name":"宜蘭縣"},"zh-HK":{"name":"宜蘭縣"}}', 17) ON CONFLICT DO NOTHING;
INSERT INTO cities (region_code, code, name, translations, sort_order) VALUES ('TW', 'HUA', 'Hualien County', '{"zh-TW":{"name":"花蓮縣"},"zh-HK":{"name":"花蓮縣"}}', 18) ON CONFLICT DO NOTHING;
INSERT INTO cities (region_code, code, name, translations, sort_order) VALUES ('TW', 'TTT', 'Taitung County', '{"zh-TW":{"name":"臺東縣"},"zh-HK":{"name":"台東縣"}}', 19) ON CONFLICT DO NOTHING;
INSERT INTO cities (region_code, code, name, translations, sort_order) VALUES ('TW', 'PEN', 'Penghu County', '{"zh-TW":{"name":"澎湖縣"},"zh-HK":{"name":"澎湖縣"}}', 20) ON CONFLICT DO NOTHING;
INSERT INTO cities (region_code, code, name, translations, sort_order) VALUES ('TW', 'KIN', 'Kinmen County', '{"zh-TW":{"name":"金門縣"},"zh-HK":{"name":"金門縣"}}', 21) ON CONFLICT DO NOTHING;
INSERT INTO cities (region_code, code, name, translations, sort_order) VALUES ('TW', 'LIE', 'Lienchiang County', '{"zh-TW":{"name":"連江縣"},"zh-HK":{"name":"連江縣"}}', 22) ON CONFLICT DO NOTHING;
INSERT INTO cities (region_code, code, name, translations, sort_order) VALUES ('HK', 'HKI', 'Hong Kong Island', '{"zh-TW":{"name":"香港島"},"zh-HK":{"name":"港島"}}', 1) ON CONFLICT DO NOTHING;
INSERT INTO cities (region_code, code, name, translations, sort_order) VALUES ('HK', 'KLN', 'Kowloon', '{"zh-TW":{"name":"九龍"},"zh-HK":{"name":"九龍"}}', 2) ON CONFLICT DO NOTHING;
INSERT INTO cities (region_code, code, name, translations, sort_order) VALUES ('HK', 'NT', 'New Territories', '{"zh-TW":{"name":"新界"},"zh-HK":{"name":"新界"}}', 3) ON CONFLICT DO NOTHING;

-- Bumped on every school change; each school row carries the version it last changed at, so products can ask "what changed since N".
INSERT INTO platform_settings (key, value, updated_at) VALUES ('schools.version', '0', 0) ON CONFLICT DO NOTHING;
