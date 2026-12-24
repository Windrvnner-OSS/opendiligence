# Drive the installed app on Linux with a made-up AI provider

For a disposable machine or container only: it creates users, and stops their processes. No keys, no real data.

1. `bash script/owner-test/linux.sh setup` and `apt-get install -y xdotool imagemagick openbox mesa-vulkan-drivers python3-openpyxl`
2. Install a package from the "OpenDiligence owner tests" workflow (artifact `OpenDiligence-linux-x64-<sha>`): `dpkg -i OpenDiligence-*.deb`.
   To test your own change, run that workflow on your branch, or follow `script/owner-test/build.py`.
3. `mkdir -p /srv/od/shots && chmod 1777 /srv/od/shots && cp script/drive/installed-app/* /srv/od/`

Run `/srv/od/od` as root. N is any small number: it gives user `odN`, display `:5N` and provider port `1880N`, so several can run at once.

| Command | What it does |
| --- | --- |
| `od up N`, `od down N` | user, virtual display, unlocked keyring, fake provider |
| `od app N`, `od stop N` | the app and its service. First start: `od click N 837 532` for "Set up", then wait about 9 s |
| `od connect N` | locks the installation to the fake provider, without the Connect dialog |
| `od deal N Widget` | makes `~/Deals/Widget`, grants its files and binds its Q&A log. Then add the folder in the window |
| `od shot N name` | `/srv/od/shots/name.png` |
| `od click N x y`, `od key N Return`, `od type N 'text'` | mouse and keyboard |
| `od sh N 'cmd'` | a command as that user; `python3 /srv/od/api.py METHOD PATH [JSON]` calls the service |

Script the assistant in `~odN/provider/script.json`, one step per request that offers tools:
`[{"tool":"read","args":{"path":"notes.txt"}},{"text":"Done."}]`. `"$last.key"` in `args` takes a key of the last tool's JSON result.
`{"status":403,"body":"…"}` and `{"sleep":5}` work too. Every request is kept in `provider/requests.jsonl`.
`provider-tls.py PORT DIR CERT` is the same over https (`CERT.pem`, `CERT.key`), with `{"redirect":"…"}` and `{"html":"…"}` steps.

Traps
- In the folder picker, type the path and press Return once. Twice goes into the first subfolder.
- The app retries many errors. Repeat a failing step, or the second attempt succeeds.
- Quit leaves the service running by default; `od stop` ends both.
- Plain http works on loopback only. A test certificate must be in the system store before the service starts.
- Don't change `/usr/share/opendiligence` while others use it. Hide or replace its files with `unshare -m` and a bind mount.
