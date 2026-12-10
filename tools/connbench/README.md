# Connection bench

Reproduces "Can't reach Home Assistant" on a wall screen with a **real** Home Assistant, this integration, and a real Chromium, with a TCP proxy in between that drops the network in different ways and orders:

| mode | what the screen's network does |
|---|---|
| `refuse` | connections are refused and open ones closed (Home Assistant down or restarting) |
| `blackhole` | new connections hang unanswered (a dead router, a firewall) |
| `halfopen` | open connections freeze silently and new ones hang: no FIN, no RST (the kiosk's Wi-Fi died) |
| `pass` | back to normal; frozen connections stay dead until the browser gives up on them |

Scenarios are in `bench.mjs` (`ha-restart`, `ha-down-7min`, `wifi-halfopen-6min`, `blackhole-then-refuse`, `flap`, `reload-refused`, `reload-blackhole`, `reload-halfopen`, `reload-while-up`, `boot-before-ha`, `pihole-down`, `tower-reboot`, `tower-lan-blocked`). With `BENCH_HOST=ha` the screen reaches Home Assistant by a hostname that the bench adds to `/etc/hosts` (needs root), and the `dns-down` steps stand for the house's DNS (a Pi-hole) being dead: open connections survive that, new ones can't resolve. Without it the screen uses the IP, as a kiosk should. Each logs a status line every 5 s (socket state, the banner, the panel's diagnostics entries, page navigations) and screenshots into `out/<scenario>/`.

```sh
HA_VENV=/path/to/venv tools/connbench/setup.sh        # starts HA on 127.0.0.1:8123, onboards, adds the integration
cd tools/connbench && ln -s ../../node_modules . && node bench.mjs reload-halfopen
```

Findings of 10 Dec 2026 (which the probe-first reload in `panel.js` answers): a `location.reload()` while Home Assistant is unreachable lands a TouchKio kiosk on its own error page, which it shows once and never retries; under a half-open network the reload leaves the page frozen on a navigation that takes minutes to fail ("the button did nothing"); the frontend notices a half-open socket after about 45 s (its ping) and a black-holed reconnect attempt takes about four minutes to time out. A kiosk that boots before Home Assistant answers (`boot-before-ha`) ends on the browser's error page too; only the kiosk's own refresh (the TouchKio `refresh` button entity) gets it off that page.

Pi-hole and the Ubuntu tower (10 Dec 2026, screen by hostname unless said): the house DNS dying on its own changes nothing, the open socket survives it; Home Assistant restarting while DNS is dead leaves the screen on "Can't reach Home Assistant" with `ERR_NAME_NOT_RESOLVED` until DNS answers again, then it recovers within 5 s (the probe-first reload waits too, since its probe can't resolve either); DNS and Home Assistant dying and returning together (the tower rebooting) recovers within 5 s of their return; with the screen on the IP, DNS never matters. A tower whose LAN side is blocked while Tailscale peers still reach it is, from the screen, the `blackhole` case: banner after about 55 s, recovery within 5 s of the block lifting.
