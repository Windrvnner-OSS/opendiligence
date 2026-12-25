S=/tmp/claude-0/s/065554040660/scratchpad; H=$S/pt/home
exec env -i PATH="$PATH" HOME=$H LANG=C.UTF-8 XDG_RUNTIME_DIR=$S/pt/run DISPLAY=:77 DBUS_SESSION_BUS_ADDRESS="$(cat $H/dbus)" NODE_EXTRA_CA_CERTS=$H/loopback.pem VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/lvp_icd.json $S/pasteapp/usr/share/opendiligence/opencode-cli serve --service
