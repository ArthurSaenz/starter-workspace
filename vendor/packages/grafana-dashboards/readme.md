# @wl/grafana-dashboards

Grafana dashboards that are the same in every brand. The package holds one template per dashboard; each
brand repo holds the rendered copy, which Terraform and the dashboard checks read as before.

## Use

A brand names itself in `devops/grafana/shared-dashboards.json`:

```json
{ "brand": "hulyo", "brandTitle": "Hulyo" }
```

From the repo root:

```sh
node vendor/packages/grafana-dashboards/src/bin.ts          # write devops/grafana/dashboards/*.json
node vendor/packages/grafana-dashboards/src/bin.ts --check  # exit 1 when a copy differs from its template
```

## Tokens

| Token             | Value        | Used in                                           |
| ----------------- | ------------ | ------------------------------------------------- |
| `__BRAND__`       | `brand`      | data source uids, tags, Athena workgroup names    |
| `__BRAND_TITLE__` | `brandTitle` | link titles, the `<Brand>Observability` namespace |

## Change a shared dashboard

1. Edit the template in `dashboards/` in starter-workspace.
2. Run `infra-kit vendor sync` to each brand, then the render command there.
3. Commit the template and the rendered copies. `--check` in the brand's CI refuses a hand edit of a copy.

## Add a dashboard

A dashboard qualifies when its JSON is equal in every brand after the brand names are replaced by the tokens.
The file name is `<uid>.json`. Shared dashboards take the numbers 90 to 99; a brand numbers its own from 00.
Each template carries the tag `shared` and starts its `description` with the generated-file notice.
