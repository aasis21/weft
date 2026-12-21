#!/usr/bin/env pwsh
# Convenience wrapper: run the Weft listener CLI from the repo (#156). The `weft` bin lives in
# extension/bin and resolves its deps from the workspace node_modules, so it runs in-place here
# rather than from the shipped ~/.copilot/extensions/weft bundle.
#
#   .\weft.ps1 run                   # run Station in this terminal (debugging)
#   .\weft.ps1 access add <path>     # share a folder with the phone
#   .\weft.ps1 help                  # every command
node "$PSScriptRoot\extension\bin\weft.mjs" @args
exit $LASTEXITCODE
