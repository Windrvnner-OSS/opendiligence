#!/bin/bash
# appup.sh <root> <work>
S=/tmp/claude-0/s/551223233298/scratchpad
export TOOLS='[["glob",{"pattern":"**/*"}],["grep",{"pattern":"EBITDA"}],["deal_changes",{}],["read",{"path":"VDR"}],["recalculate_workbook",{"source":"Financials/p2-saved-control.xlsx","outputs":["Model!B4"],"scenarios":[[{"cell":"Model!B2","value":200}]]}]]'
exec /home/user/opendiligence/packages/core/test/repro/app/up.sh "$1" "$2"
