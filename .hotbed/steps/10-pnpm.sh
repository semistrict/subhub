npm install --global --force --prefix "$XDG_DATA_HOME/pnpm" pnpm@10.34.0
mkdir -p "$HOTBED_BIN"
ln -sf "$XDG_DATA_HOME/pnpm/bin/pnpm" "$HOTBED_BIN/pnpm"
