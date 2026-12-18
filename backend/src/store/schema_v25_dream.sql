-- Exact source message identities for new digests. Empty means the digest
-- predates per-message provenance and only the old inclusive range is known.
ALTER TABLE personal_episodes ADD COLUMN source_seqs TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(source_seqs) AND json_type(source_seqs)='array');
ALTER TABLE personal_episodes ADD COLUMN manual INTEGER NOT NULL DEFAULT 0
    CHECK (manual IN (0,1));

CREATE TRIGGER personal_episodes_generation_ai AFTER INSERT ON personal_episodes
BEGIN
    UPDATE work_memory_state SET generation=generation+1 WHERE id=1;
END;
CREATE TRIGGER personal_episodes_generation_au AFTER UPDATE ON personal_episodes
BEGIN
    UPDATE work_memory_state SET generation=generation+1 WHERE id=1;
END;
CREATE TRIGGER personal_episodes_generation_ad AFTER DELETE ON personal_episodes
BEGIN
    UPDATE work_memory_state SET generation=generation+1 WHERE id=1;
END;

-- A common filter for the health screen and consolidation. An assistant
-- response can echo a forgotten input, even if it is not itself a source.
CREATE VIEW dream_transcript AS
SELECT m.seq,m.chat_id,m.item,
       (SELECT MAX(i.message_seq) FROM inputs i WHERE i.run_id=m.run_id
        AND i.message_seq<m.seq AND i.user_authored=1 AND i.rewound=0
        AND i.deleted_item_hash IS NULL) AS parent_seq
FROM messages m JOIN runs r ON r.id=m.run_id AND r.chat_id=m.chat_id
WHERE m.chat_id='top' AND r.silent=0
  AND COALESCE(trim(json_extract(m.item,'$.text')),'')<>''
  AND ((json_extract(m.item,'$.type')='assistant'
        AND NOT EXISTS(SELECT 1 FROM inputs i WHERE i.run_id=m.run_id
            AND i.user_authored=1 AND (i.rewound=1 OR i.deleted_item_hash IS NOT NULL)))
       OR (json_extract(m.item,'$.type')='user' AND EXISTS(
           SELECT 1 FROM inputs i WHERE i.message_seq=m.seq AND i.run_id=m.run_id
           AND i.user_authored=1 AND i.rewound=0 AND i.deleted_item_hash IS NULL)))
  AND NOT EXISTS(SELECT 1 FROM inputs i JOIN work_memory_exclusions x
    ON x.source_message_seq=i.message_seq WHERE i.run_id=m.run_id
    AND (i.message_seq=m.seq OR json_extract(m.item,'$.type')='assistant'));

-- Share the same provenance rules in the editor, subsequent consolidation,
-- hygiene and every recall lane. A forgotten digest must not be used by a
-- later model to write a new, otherwise valid digest.
CREATE VIEW visible_personal_episodes AS
SELECT e.* FROM personal_episodes e
WHERE NOT EXISTS (
    SELECT 1 FROM json_each(e.source_seqs) source
    WHERE NOT EXISTS (SELECT 1 FROM dream_transcript t
                      WHERE t.seq=source.value AND t.chat_id=e.chat_id)
)
AND (json_array_length(e.source_seqs)>0 OR NOT EXISTS (
    SELECT 1 FROM work_memory_exclusions x
    WHERE x.source_message_seq BETWEEN e.seq_start AND e.seq_end
));
