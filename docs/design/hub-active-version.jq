# jq -er -f docs/design/hub-active-version.jq < deployments.json
# Wrangler may return the deployments oldest-first. Never infer activity by position.
def utckey:
  capture("^(?<seconds>[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(?:\\.(?<fraction>[0-9]{1,9}))?Z$")
  | [.seconds, (((.fraction // "") + "000000000")[0:9])];
if type != "array" or length == 0 then error("missing deployment history") else . end
| map(. as $deployment | [(.created_on | utckey)] as $keys
      | if ($keys | length) != 1 then error("invalid deployment time") else
          {key: $keys[0], versions: $deployment.versions}
        end)
| sort_by(.key)
| if length > 1 and .[-1].key == .[-2].key then error("ambiguous newest deployment") else .[-1].versions end
| if type != "array" or length != 1 or .[0].percentage != 100 then error("no single active version at 100%") else .[0].version_id end
| if type == "string" and test("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
  then . else error("invalid active version ID") end
