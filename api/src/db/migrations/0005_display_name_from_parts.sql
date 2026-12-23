-- display_name is derived from the family and given name from now on (src/lib/names.ts `displayNameFrom`): "周恭煥" when either part has a
-- Han character, "Ada Lovelace" otherwise, 50 characters at most. This rewrites the names stored before that rule. Data only, so the
-- previous Worker keeps working; running it again changes nothing. Accounts with neither part keep their name (it is all we know of
-- them), deleted ones their placeholder. updated_at is the profileVersion the products compare, so it goes up where the name changed.
-- The bracket list is Unicode's Script=Han (Postgres has no \p{Han}); the btrim list is what JavaScript's trim() removes.
UPDATE users u
SET display_name = n.name,
    updated_at = GREATEST(u.updated_at + 1, (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint)
FROM (
  SELECT c.id, btrim(left(c.name, 50), c.ws) AS name
  FROM (
    SELECT p.id, p.ws,
           CASE
             WHEN p.g || p.f ~ '[\u2E80-\u2E99\u2E9B-\u2EF3\u2F00-\u2FD5\u3005\u3007\u3021-\u3029\u3038-\u303B\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFA6D\uFA70-\uFAD9\U00016FE2\U00016FE3\U00016FF0-\U00016FF6\U00020000-\U0002A6DF\U0002A700-\U0002B81D\U0002B820-\U0002CEAD\U0002CEB0-\U0002EBE0\U0002EBF0-\U0002EE5D\U0002F800-\U0002FA1D\U00030000-\U0003134A\U00031350-\U00033479]'
               THEN p.f || p.g
             ELSE btrim(p.g || ' ' || p.f, ' ')
           END AS name
    FROM (
      SELECT x.id, w.ws, btrim(COALESCE(x.given_name, ''), w.ws) AS g, btrim(COALESCE(x.family_name, ''), w.ws) AS f
      FROM users x
      CROSS JOIN (
        SELECT E' \t\n\u000B\f\r\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF' AS ws
      ) w
      WHERE x.deleted_at IS NULL
    ) p
  ) c
) n
WHERE u.id = n.id AND n.name <> '' AND u.display_name <> n.name;
