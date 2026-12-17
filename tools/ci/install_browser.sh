#!/usr/bin/env bash
# Install Playwright's Chromium and its system libraries on a GitHub runner, riding out a package server
# that fails now and then: on 16 Dec 2026 packages.microsoft.com answered 403 to apt-get update and one of
# the nightly battery's four jobs never started. Three tries; after a failure the runner's Microsoft package
# list (which the browser doesn't need) is dropped before trying again.
set -u
for k in 1 2 3; do
  if npx playwright install --with-deps chromium; then exit 0; fi
  echo "::warning::browser install failed (try $k of 3)"
  sudo rm -f /etc/apt/sources.list.d/microsoft-prod.list /etc/apt/sources.list.d/microsoft-prod.sources
  [ "$k" -lt 3 ] && sleep $((k * 20))
done
echo "::error::browser install failed three times: a problem on GitHub's side, not in the app"
exit 1
