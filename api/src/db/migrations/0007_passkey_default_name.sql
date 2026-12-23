-- A passkey whose provider is unknown is named "Passkey" from now on; it used to be "Passkey (synced)" when the credential may be synced,
-- which told people nothing they could use. Renames the ones stored so. Data only, so the previous Worker keeps working; running it again
-- changes nothing. A name somebody chose stays (nobody types this one).
UPDATE passkeys SET name = 'Passkey' WHERE name = 'Passkey (synced)';
