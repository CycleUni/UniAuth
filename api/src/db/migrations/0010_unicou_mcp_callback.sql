-- Where people come back to after signing in for UniCou's MCP server (AI apps, https://unicou.app/mcp). Added to whatever UniCou has
-- registered; nothing is replaced or removed. Data only, so the previous Worker keeps working; running it again changes nothing. The
-- list stays editable in the console.
UPDATE clients
SET redirect_uris = (redirect_uris::jsonb || '["https://unicou.app/mcp/callback"]'::jsonb)::text
WHERE id = 'unicou' AND NOT redirect_uris::jsonb @> '["https://unicou.app/mcp/callback"]'::jsonb;
