# Sales policies

Each folder holds one company's sales policies, loaded by `npm run embed` into that company's database:

- `shared-company/`: the shared-tier company you sign up for on the step 8 server.
- `northwind/`: Northwind Retail, the enterprise company in its own Neon project. Its discount limits are lower.

Each document is a title line and numbered rules. One rule becomes one passage, cited by document and line (book lesson 19.13). `documents.json` lists which documents count; the loader loads only those (lesson 19.15), so a draft or an old email in the folder is never searchable.
