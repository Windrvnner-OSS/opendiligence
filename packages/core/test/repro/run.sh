#!/bin/bash
# Prints what the real tools of the installed app return for made-up files. Usage: run.sh <issue number>
set -eu
here=$(cd "$(dirname "$0")" && pwd); cd "$here/../.."
home=$(mktemp -d); trap 'chmod -R u+rwX "$home"; rm -rf "$home"' EXIT
room=$home/room; mkdir -p "$room/VDR" "$home/tmp"
marker=$home/installation.json
setup='{"id":"11111111-1111-4111-8111-111111111111","state":"setup"}'
locked='{"id":"11111111-1111-4111-8111-111111111111","state":"locked","connection":{"providerID":"openai","method":"key","baseURL":"https://api.openai.com/v1","identity":"synthetic","credentialID":"cred_synthetic"}}'
echo "$setup" > "$marker"
export OPENDILIGENCE_INSTALLATION=$marker HOME=$home TMPDIR=$home/tmp OPENCODE_TEST_HOME=$home
export XDG_CONFIG_HOME=$home/c XDG_DATA_HOME=$home/d XDG_CACHE_HOME=$home/k XDG_STATE_HOME=$home/s
unset OPENCODE_CLIENT
# Root can open everything, so chmod 000 needs a process without that right.
drop=(); [ "$(id -u)" = 0 ] && drop=(setpriv --bounding-set -dac_override,-dac_read_search --inh-caps -all)
bun_test() { "${drop[@]}" bun test --preload ./test/diligence/preload.ts --timeout 100000 "$@" 2>&1; }
tools() { ROOM=$room PLAN="{\"selection\":{\"folders\":[\"VDR\"],\"files\":[]},\"steps\":[$1]}" bun_test ./test/repro/tools.ts; }
step() { echo "{\"tool\":\"$1\",\"input\":$2}"; }
case $1 in
  338)
    python3 "$here/make_pdfs.py" "$home"; cp -p "$home/v1.pdf" "$room/VDR/T.pdf"
    read=$(step read '{"path":"VDR/T.pdf"}')
    tools "$read,{\"sh\":\"cp -p $home/v2.pdf VDR/T.pdf\"},$read,$(step deal_changes '{}')"
    echo "=== after a restart"; tools "$read" ;;
  352)
    python3 "$here/make_pdfs.py" "$home"; mv "$home/mixed21mb.pdf" "$room/VDR/"
    tools "$(step read '{"path":"VDR/mixed21mb.pdf"}'),$(step read '{"path":"VDR/mixed21mb.pdf","pages":"2"}')" ;;
  349)
    for i in $(seq 100 229); do echo a > "$room/VDR/f$i.txt"; done
    mkdir "$room/VDR/Tax"; echo a > "$room/VDR/Tax/x.txt"; chmod 000 "$room/VDR/Tax"
    tools "$(step glob '{"pattern":"**/f10*"}'),$(step glob '{"pattern":"**/*"}'),$(step grep '{"pattern":"zebra"}')" ;;
  344|350|351|353)
    cp "$here"/office/* "$room/VDR/"; steps=""
    for f in "$room"/VDR/*; do steps+="$(step read "{\"path\":\"VDR/$(basename "$f")\"}"),"; done
    tools "$steps$(step grep '{"pattern":"EBITDA"}')" ;;
  348) CLAIM=6 bun_test ./test/repro/access.ts ;;
  339) CLAIM=7 bun_test ./test/repro/access.ts ;;
  342) echo "$locked" > "$marker"; MODEL_XLSX=$here/Model.xlsx bun_test ./test/repro/citation.ts ;;
  # Also needs the workbook helper, opencode-workbook, beside the Office engine.
  337|341|354|355) unset OPENDILIGENCE_INSTALLATION; REPRO_OUT=$home/out.txt bun test --timeout 100000 ./test/repro/workbook-launch.ts; cat "$home/out.txt" ;;
  *) echo "No case for $1"; exit 2 ;;
esac
