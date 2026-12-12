# PanoOne contract schemas (drafts)

These JSON Schemas (draft 2020-12) are the contracts of the all-in-plugin
architecture, committed as drafts in M0
([design §21.2](../docs/architecture/all-in-plugin.md#212-milestones)).
They change freely until plugin API 1.0 (M6). After that, a breaking change
gets a new file with the next version number.

| File | Contract | Design |
| --- | --- | --- |
| `record-1.json` | A record as plugins emit it and projects store it. `#/$defs/stored` is the stored shape; `#/$defs/apiView` adds the derived `source`, `key` and `kind`. | §6.2, Appendix C |
| `plugin-manifest-1.json` | `plugin.json`, manifestVersion 1 | §7.1, Appendix A |
| `fetch-plan-1.json` | Fetch plan templates returned by `source.resolve` | §8.3, Appendix G |
| `flow-3.json` | Processing flows, `panoone-flow` schemaVersion 3 | §9.4, Appendix H |
| `workflow-1.json` | Workflow templates, `panoone-workflow` schemaVersion 1 | §9.4, Appendix H |
| `ppp-1.json` | PanoOne Plugin Protocol messages: JSON-RPC 2.0 envelopes, params per method, and result schemas under `#/$defs/results/<name>` | §7.6, Appendix B |
| `ppp-1.catalog.json` | Every PPP method with its direction, kind, params and result | Appendix B |
| `node-p4-1.json` | Node p4 registration, pairing, discovery, leases, and results. Use the named definition under `#/$defs` for each message body. | §10, Appendix I |

`examples/valid/` holds documents that must validate, and `examples/invalid/`
holds cases that must fail, each with the JSON Pointer of the expected error.
The design's own examples (the §7.1 manifest, the Appendix C record and the
Appendix G templates) are read from the design document at test time, so the
document and the schemas cannot drift apart.

## Checks the schemas do not make

These rules are enforced by the kernel and the plan evaluator, not by JSON Schema:

- **Records:** a new source stores `source` and `provider` with the same value;
  `key` is `<source>:<id>`; source fields are declared in the plugin's field
  catalog and do not collide with canonical names.
- **Manifests:** `legacyProvider` only in bundled plugins; every file the
  manifest references is listed in `files`; two active plugins never claim the
  same namespace.
- **Fetch plans:** expression and template syntax; at most 64 variables and
  64 KiB per plan; `{var.*}` references point at variables defined earlier;
  instantiated URLs stay within the plugin's `network.hosts`.

## Running the tests

```sh
npm ci --prefix service-runtime
npm run test:contracts
```

The tests also run 0.6.6's `normalize_record` on the import fixtures in
`scripts/checks/fixtures/`, so they need Python with
`mapillary-runtime/requirements.txt` installed (set `PYTHON` to choose the
interpreter). The `Contract Schemas` workflow runs them on pull requests into
`all-in-plugin`.
