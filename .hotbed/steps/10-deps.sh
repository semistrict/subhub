# hotbed: every-pull
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
corepack enable --install-directory "$HOTBED_BIN" pnpm
pnpm install --frozen-lockfile
