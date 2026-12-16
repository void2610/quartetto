# quartetto の配布用 flake (RL-10)。
# nix-darwin や NixOS の設定から中継と Worker の CLI を直接参照できるようにする。
{
  description = "quartetto — 中継エージェントの配布 (RL-10)";

  inputs = {
    # nix-config 側の nixpkgs (nixpkgs-unstable) に合わせる
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
  };

  outputs =
    { self, nixpkgs }:
    let
      # Apple Silicon の Mac (Conductor の台・もう1台の Mac) と、控えの Conductor を置く Windows の台 (NixOS-WSL) に配る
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
          connectionDeps = ''
            mkdir -p node_modules/@quartetto
            cp -r packages/core node_modules/@quartetto/core
            cp -r tools/connection node_modules/@quartetto/connection
          '';
          nodeTool = nodeToolWithDeps { };
          nodeToolWithDeps = deps: name: entry: description: pkgs.stdenv.mkDerivation {
            pname = "quartetto-${name}";
            version = "0.1.0";
            src = self;
            nativeBuildInputs = [ pkgs.esbuild ];
            buildPhase = ''
              runHook preBuild
              ${connectionDeps}
              esbuild ${entry} --bundle --platform=node --format=esm --outfile=${name}.mjs \
                ${pkgs.lib.concatMapStringsSep " " (dep: "--external:${dep}") (builtins.attrNames deps)}
              runHook postBuild
            '';
            installPhase = ''
              runHook preInstall
              mkdir -p $out/bin $out/libexec
              cp ${name}.mjs $out/libexec/
              ${pkgs.lib.concatStrings (pkgs.lib.mapAttrsToList (dep: src: ''
                mkdir -p "$out/libexec/node_modules/${dep}"
                tar -xzf ${src} -C "$out/libexec/node_modules/${dep}" --strip-components=1
              '') deps)}
              cat > $out/bin/${name} <<'EOF'
              #!/bin/sh
              exec ${pkgs.nodejs_24}/bin/node @out@/libexec/${name}.mjs "$@"
              EOF
              substituteInPlace $out/bin/${name} --replace-fail @out@ $out
              chmod +x $out/bin/${name}
              runHook postInstall
            '';
            meta.description = description;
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
              ${connectionDeps}
              mkdir -p node_modules/ws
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

          qt-relay = nodeTool "qt-relay" "tools/qt-relay/src/cli.ts" "SSH 中継のクライアント (6.13)。ssh の ProxyCommand として使う";
          qt-connection = nodeTool "qt-connection" "tools/connection/src/cli.ts" "接続先と鍵の管理";
          qt-request = nodeTool "qt-request" "mods/conductor/runner/request.ts" "Worker 起動依頼の登録と照会";
          qt-runner = nodeTool "qt-runner" "mods/conductor/runner/main.ts" "Mac の Worker 起動と監視";
          qt-monitor = nodeTool "qt-monitor" "mods/conductor/monitor/main.ts" "Hub の定期監視と Console の発言の受け付け";
          # Playwright は実行時に自分のパッケージからブラウザの定義を読む。
          qt-muse = nodeToolWithDeps {
            playwright-core = pkgs.fetchurl {
              url = "https://registry.npmjs.org/playwright-core/-/playwright-core-1.65.1.tgz";
              hash = "sha512-hqPpz7blSMPxWVdoeE1yiBSzXsKiVOd2k+kjCvmUywD2GPO2Dd9HfcWnq9NN0GHbNZDFgZ9JfBFr+X5/BLo0qw==";
            };
          } "qt-muse" "tools/qt-muse/src/cli.ts" "Muse の操作と使用量の確認";

          default = relay-agent;
        }
      );

      # ログイン時の監視は、作業コピーや Claude のセッションが開けないときにも起動できる必要がある。
      checks = nixpkgs.lib.genAttrs systems (
        system:
        let
          pkgs = import nixpkgs { inherit system; };
          monitor = self.packages.${system}.qt-monitor;
          muse = self.packages.${system}.qt-muse;
        in
        {
          qt-monitor = pkgs.runCommand "qt-monitor-standalone" { } ''
            ${monitor}/bin/qt-monitor --help | grep -F 'qt-monitor [--once]' > "$out"
          '';
          qt-muse = pkgs.runCommand "qt-muse-standalone" { } ''
            status=0
            ${muse}/bin/qt-muse > "$out" || status=$?
            test "$status" -eq 2
            grep -F 'usage: qt-muse' "$out"
          '';
        }
      );
    };
}
