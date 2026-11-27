# quartetto の配布用 flake (RL-10)。
# いま出すのは中継エージェントだけで、nix-config (sample-team/nix-config) が
# input として取り込み、launchd の ProgramArguments に使う。
{
  description = "quartetto — 中継エージェントの配布 (RL-10)";

  inputs = {
    # nix-config 側の nixpkgs (nixpkgs-unstable) に合わせる
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
  };

  outputs =
    { self, nixpkgs }:
    let
      # 配布先は mac01 / mac02 ともに Apple Silicon の Mac だけ (RL-08)
      system = "aarch64-darwin";
      pkgs = import nixpkgs { inherit system; };

      # ws は npm の tarball を固定で取り込む。pnpm の node_modules は flake の
      # ソースに含まれないため、esbuild で束ねる材料をここで用意する
      wsSrc = pkgs.fetchurl {
        url = "https://registry.npmjs.org/ws/-/ws-8.21.0.tgz";
        hash = "sha256-0ItyazquOg/tUhig2aSyrI111K1FOpJx21X+OOlOtM8=";
      };
    in
    {
      packages.${system} = rec {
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

        default = relay-agent;
      };
    };
}
