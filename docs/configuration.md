# Configuration example

Add to `~/.config/opencode/opencode.json` or `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-shared-memory",
      "options": {
        "storagePath": "~/.local/share/opencode/shared-memory",
        "storage": { "provider": "filesystem" },
        "llm": {
          "provider": "opencode",
          "providerID": "YOUR_PROVIDER_ID",
          "modelID": "YOUR_CHEAP_MODEL_ID",
          "maxInputChars": 14000,
          "maxOutputTokens": 1800,
          "timeoutMs": 30000
        },
        "search": {
          "provider": "files",
          "maxResults": 8
        },
        "privacy": {
          "excludeAgents": ["manul"],
          "excludeDirectoryPatterns": ["/absolute/path/to/manul-workspaces/**"],
          "privateMarkerFiles": [".opencode-shared-memory-private"]
        }
      }
    }
  ]
}
```

Do not use the friendly model label as `modelID` unless OpenCode reports the exact same ID. Check the `providerID` and `modelID` configured in your OpenCode model picker/provider list.

To exclude a generic agent that runs Manul tasks:

- add its OpenCode agent ID to `privacy.excludeAgents`; or
- configure a glob covering only Manul's dedicated workspace directories; or
- place `.opencode-shared-memory-private` in each Manul workspace root.

Excluded sessions still receive shared knowledge through injected indexes and `memory_search`/`memory_read` tools.
