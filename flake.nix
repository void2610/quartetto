# quartetto の配布用 flake (RL-10)。
# 中継エージェントと qt-gui-run (FIX-27) と qt-relay (FIX-32) を出す。nix-config
# (sample-team/nix-config) が input として取り込み、launchd の
# ProgramArguments や利用ユーザーの ~/.local/bin に使う。
{
  description = "quartetto — 中継エージェントの配布 (RL-10)";

  inputs = {
    # nix-config 側の nixpkgs (nixpkgs-unstable) に合わせる
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
  };

  outputs =
    { self, nixpkgs }:
    let
      # Apple Silicon の Mac (Conductor の Mac・2台目の Mac) と、控えの Conductor を置く Windows の実行先 (NixOS-WSL) に配る
      systems = [
        "aarch64-darwin"
        "x86_64-linux"
      ];
    in
    {
      packages = nixpkgs.lib.genAttrs systems (
        system:
        let
          pkgs = import nixpkgs { inherit system; };

          # ws は npm の tarball を固定で取り込む。pnpm の node_modules は flake の
          # ソースに含まれないため、esbuild で束ねる材料をここで用意する
          wsSrc = pkgs.fetchurl {
            url = "https://registry.npmjs.org/ws/-/ws-8.21.0.tgz";
            hash = "sha256-0ItyazquOg/tUhig2aSyrI111K1FOpJx21X+OOlOtM8=";
          };
        in
        rec {
          # relay-agent を esbuild で1ファイルにまとめ、Node.js 24 で包んだ実行ファイル (RL-10)
          relay-agent = pkgs.stdenv.mkDerivation {
            pname = "quartetto-relay-agent";
            version = "0.1.0";
            src = self;

            nativeBuildInputs = [ pkgs.esbuild ];

            buildPhase = ''
              runHook preBuild
              # ワークスペースの解決を再現する: @quartetto/core と ws を node_modules に置く
              mkdir -p node_modules/@quartetto node_modules/ws
              cp -r packages/core node_modules/@quartetto/core
              tar -xzf ${wsSrc} -C node_modules/ws --strip-components=1
              # ws も含めて1ファイルに束ねる (配布先に node_modules を持ち込まないため)。
              # ws が内部で require を動的に使うため、banner で createRequire を用意する
              esbuild tools/relay-agent/src/cli.ts --bundle --platform=node \
                --format=esm --outfile=relay-agent.mjs \
                --banner:js="import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"
              runHook postBuild
            '';

            installPhase = ''
              runHook preInstall
              mkdir -p $out/bin $out/libexec
              cp relay-agent.mjs $out/libexec/relay-agent.mjs
              # Node.js 24 の実体パスを埋め込んだ起動スクリプトを置く
              cat > $out/bin/quartetto-relay-agent <<'EOF'
              #!/bin/sh
              exec @node@/bin/node @out@/libexec/relay-agent.mjs "$@"
              EOF
              substituteInPlace $out/bin/quartetto-relay-agent \
                --replace-fail @node@ ${pkgs.nodejs_24} \
                --replace-fail @out@ $out
              chmod +x $out/bin/quartetto-relay-agent
              runHook postInstall
            '';

            meta.description = "quartetto の SSH 中継エージェント (6.13)";
          };

          # qt-gui-run を esbuild で1ファイルにまとめ、Node.js 24 で包んだ実行ファイル (FIX-27)。
          # GUI セッションで1回だけコマンドを動かす補助スクリプトで、依存はない
          qt-gui-run = pkgs.stdenv.mkDerivation {
            pname = "quartetto-qt-gui-run";
            version = "0.1.0";
            src = self;

            nativeBuildInputs = [ pkgs.esbuild ];

            buildPhase = ''
              runHook preBuild
              esbuild tools/qt-gui-run/src/cli.ts --bundle --platform=node \
                --format=esm --outfile=qt-gui-run.mjs
              runHook postBuild
            '';

            installPhase = ''
              runHook preInstall
              mkdir -p $out/bin $out/libexec
              cp qt-gui-run.mjs $out/libexec/qt-gui-run.mjs
              cat > $out/bin/qt-gui-run <<'EOF'
              #!/bin/sh
              exec @node@/bin/node @out@/libexec/qt-gui-run.mjs "$@"
              EOF
              substituteInPlace $out/bin/qt-gui-run \
                --replace-fail @node@ ${pkgs.nodejs_24} \
                --replace-fail @out@ $out
              chmod +x $out/bin/qt-gui-run
              runHook postInstall
            '';

            meta.description = "Mac の GUI セッションでコマンドを1回だけ動かす (FIX-27)";
          };

          # Conductor (R-37) が 2台目の Mac への ssh の ProxyCommand に使う (FIX-32)
          qt-relay = pkgs.stdenv.mkDerivation {
            pname = "quartetto-qt-relay";
            version = "0.1.0";
            src = self;

            nativeBuildInputs = [ pkgs.esbuild ];

            buildPhase = ''
              runHook preBuild
              esbuild tools/qt-relay/src/cli.ts --bundle --platform=node \
                --format=esm --outfile=qt-relay.mjs
              runHook postBuild
            '';

            installPhase = ''
              runHook preInstall
              mkdir -p $out/bin $out/libexec
              cp qt-relay.mjs $out/libexec/qt-relay.mjs
              cat > $out/bin/qt-relay <<'EOF'
              #!/bin/sh
              exec @node@/bin/node @out@/libexec/qt-relay.mjs "$@"
              EOF
              substituteInPlace $out/bin/qt-relay \
                --replace-fail @node@ ${pkgs.nodejs_24} \
                --replace-fail @out@ $out
              chmod +x $out/bin/qt-relay
              runHook postInstall
            '';

            meta.description = "SSH 中継のクライアント (6.13)。ssh の ProxyCommand として使う";
          };

          default = relay-agent;
        }
      );
    };
}
