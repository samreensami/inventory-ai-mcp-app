-- Step 8: search by meaning with pgvector (book lessons 19.13 to 19.16).
--
-- Three things, all company data, under the same forced row-level security
-- as every other table (migration 0006):
--
--   policy_documents  one row per policy document a company has (discounts,
--                     returns, credit terms), so a citation can show its title.
--   policy_passages   one row per rule: the document, the line it is on, its
--                     text, and its embedding (1,024 numbers from bge-m3).
--   products          gains a plain description and an embedding of it, so
--                     find_products can search the catalog by meaning.
--
-- Runs on every database that holds company data: the shared branch and each
-- enterprise company's own project (npm run db:migrate:all), so Northwind's
-- passages live in Northwind's database, never in the shared one.

-- pgvector adds the vector type, the distance operators (<=> is cosine
-- distance) and the HNSW index. Neon ships it; the owner role may create it.
CREATE EXTENSION IF NOT EXISTS vector;

-- ---------------------------------------------------------------------------
-- Policy documents
-- ---------------------------------------------------------------------------
CREATE TABLE policy_documents (
  org_id       text        NOT NULL CHECK (org_id <> ''),
  -- A short slug such as 'discounts': what a citation names, with the line.
  document_id  text        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  title        text        NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  -- Goes up by one each time the document is replaced, so an answer from an
  -- old version can be told apart from the current one.
  version      integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  -- Who loaded it: a user ID from the tenant context, or 'loader' for npm run embed.
  updated_by   text,
  PRIMARY KEY (org_id, document_id)
);

-- ---------------------------------------------------------------------------
-- Policy passages: one per rule
-- ---------------------------------------------------------------------------
-- The company and the embedding sit on the SAME row (book lesson 19.13): with
-- the embedding in a table of its own, the vector index can pick its nearest
-- rows from every company before the join keeps the asking company's, and
-- the search comes back short, without an error.
CREATE TABLE policy_passages (
  org_id           text         NOT NULL CHECK (org_id <> ''),
  document_id      text         NOT NULL,
  -- The line in the document where the rule is, counted the way a person
  -- reading the file counts it, so "discounts, line 5" is checkable in one look.
  line             integer      NOT NULL CHECK (line >= 1),
  content          text         NOT NULL CHECK (length(content) BETWEEN 1 AND 2000),
  -- A fingerprint of the text, computed by the database itself. MD5 because
  -- a generated column needs an immutable function, and md5(text) is one
  -- (sha256 needs convert_to, which isn't). It only detects a changed text;
  -- it protects nothing, so MD5's weakness doesn't matter here.
  content_md5      text         GENERATED ALWAYS AS (md5(content)) STORED,
  -- 1,024 numbers: the length bge-m3 makes. The type rejects any other length.
  embedding        vector(1024) NOT NULL,
  -- Which model made the embedding. Two models' numbers can't be compared,
  -- so every search reads only rows made by the model it is using.
  embedding_model  text         NOT NULL CHECK (embedding_model <> ''),
  -- The fingerprint of the text that was embedded. If a rule's text changes
  -- without being embedded again, this no longer matches and the change is
  -- refused (error 23514), so no search ever runs on a stale embedding.
  embedded_md5     text         NOT NULL,
  CONSTRAINT policy_passages_embedding_current CHECK (embedded_md5 = content_md5),
  PRIMARY KEY (org_id, document_id, line),
  -- The company is part of the foreign key: a passage can only belong to its
  -- own company's document. Deleting a document deletes its passages.
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- The search narrows to one company and one model first, then orders by distance.
CREATE INDEX policy_passages_company_model_idx ON policy_passages (org_id, embedding_model);

-- The vector index (HNSW), measuring by cosine distance: vector_cosine_ops
-- must match the <=> the search orders by, or the database can't use it. At
-- a dozen passages per company the database searches exactly and ignores it
-- (instruction 8 checks with EXPLAIN); it is built now so it is already there
-- when a company grows, because building one later on a big table is slow.
CREATE INDEX policy_passages_embedding_idx ON policy_passages USING hnsw (embedding vector_cosine_ops);

-- ---------------------------------------------------------------------------
-- Product descriptions, searchable by meaning
-- ---------------------------------------------------------------------------
ALTER TABLE products
  ADD COLUMN description text CHECK (length(description) BETWEEN 1 AND 500),
  ADD COLUMN description_md5 text GENERATED ALWAYS AS (md5(description)) STORED,
  ADD COLUMN description_embedding vector(1024),
  ADD COLUMN description_model text,
  ADD COLUMN description_embedded_md5 text,
  -- An embedding always says which model made it and which text it was made from.
  ADD CONSTRAINT products_description_embedding_complete CHECK (
    (description_embedding IS NULL) = (description_model IS NULL)
    AND (description_embedding IS NULL) = (description_embedded_md5 IS NULL)
  ),
  -- Changing a description without embedding it again is refused, as for passages.
  ADD CONSTRAINT products_description_embedding_current CHECK (
    description_embedding IS NULL OR description_embedded_md5 = description_md5
  );

-- One plain sentence per sample product, for every company's copy of it (the
-- demo company's and each company seeded from it). This runs as the owner,
-- outside any company, which is why it matches by product name. Embeddings are
-- added later by npm run embed, once per company, with the real model.
UPDATE products AS p
SET description = d.description
FROM (VALUES
  ('Basmati Rice 5kg',  'Long-grain aged basmati rice in a 5 kg bag, for biryani, pulao and everyday steamed rice.'),
  ('Sella Rice 10kg',   'Parboiled golden sella rice in a 10 kg bag; firm grains that stay separate, for restaurants and large family cooking.'),
  ('Chakki Atta 10kg',  'Stone-ground whole wheat flour in a 10 kg bag, for roti, chapati and paratha.'),
  ('Chana Dal 1kg',     'Split Bengal gram lentils in a 1 kg pack, for dal, halwa and savoury snacks.'),
  ('Masoor Dal 1kg',    'Split red lentils in a 1 kg pack that cook quickly into a soft, everyday dal.'),
  ('Moong Dal 1kg',     'Split yellow mung lentils in a 1 kg pack, light and easy to digest, for khichdi and soups.'),
  ('Canola Oil 5L',     'Canola cooking oil in a 5 litre bottle, low in saturated fat, for frying and everyday cooking.'),
  ('Sunflower Oil 5L',  'Refined sunflower cooking oil in a 5 litre bottle, light in taste, for deep frying and baking.'),
  ('Black Tea 950g',    'Strong black tea leaves in a 950 g pack, for doodh patti and milky chai.'),
  ('Green Tea 25 bags', 'Green tea in a box of 25 tea bags, a light caffeinated drink with no milk needed.')
) AS d(name, description)
WHERE p.name = d.name;

-- The same kind of vector index for products, measuring by cosine distance.
CREATE INDEX products_description_embedding_idx ON products USING hnsw (description_embedding vector_cosine_ops);

-- ---------------------------------------------------------------------------
-- Row-level security: the same single policy as every other company table
-- ---------------------------------------------------------------------------
ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_documents
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_passages
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- ---------------------------------------------------------------------------
-- What the Worker's role may do
-- ---------------------------------------------------------------------------
-- Every member's search reads both tables. Replacing a document (the
-- admin-only add_policy_document tool, which checks the role itself, and the
-- npm run embed loader, which runs as this role too) deletes and inserts its
-- passages and inserts or updates the document. Row-level security keeps all
-- of it inside the caller's own company.
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents TO stockroom_connector;
GRANT SELECT, INSERT, DELETE ON policy_passages TO stockroom_connector;

-- The loader may write a product's embedding, and nothing else about it.
GRANT UPDATE (description_embedding, description_model, description_embedded_md5) ON products TO stockroom_connector;

-- TRUNCATE ignores row-level security (see 0005).
REVOKE TRUNCATE ON policy_documents, policy_passages FROM CURRENT_USER;
