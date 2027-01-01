{
  description = "Cross-platform Nix Configuration for macOS and NixOS (Desktop/Laptop)";

  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";

    # macOS Specific
    darwin.url = "github:nix-darwin/nix-darwin";
    darwin.inputs.nixpkgs.follows = "nixpkgs";

    # Home Manager
    home-manager.url = "github:nix-community/home-manager";
    home-manager.inputs.nixpkgs.follows = "nixpkgs";

    # Declarative disk layout (GPT/mdadm RAID/XFS/swap) for the Arch install*.sh replacement:
    # `make nix/install/nixos` runs the per-host disko script (hosts/<h>/disk.nix).
    disko.url = "github:nix-community/disko";
    disko.inputs.nixpkgs.follows = "nixpkgs";

    # Encrypted secrets (login hash, ...) decrypted at activation with a per-host age key; the module is
    # inert until custom.secrets.enable (modules/nixos/core/secrets.nix).
    sops-nix.url = "github:Mic92/sops-nix";
    sops-nix.inputs.nixpkgs.follows = "nixpkgs";

    # apple/container (aarch64-darwin only) — packages the signed .pkg release via Nix
    # and manages the Kata Linux kernel as a derivation instead of an ad-hoc curl+installer
    # step. See modules/darwin/containerization.nix for the services.containerization wiring.
    nix-apple-container.url = "github:halfwhey/nix-apple-container";
    nix-apple-container.inputs.nixpkgs.follows = "nixpkgs";

    # Dotfiles repository root (one level above nix/).
    # Using a path input makes the repo root a Nix store path, which is
    # accessible in pure evaluation mode — eliminating the need for
    # hardcoded absolute host paths in dotfilesPath.
    dotfiles-root = {
      url = "path:..";
      flake = false;
    };
  };

  outputs =
    inputs@{
      self,
      nixpkgs,
      darwin,
      home-manager,
      disko,
      sops-nix,
      dotfiles-root,
      ...
    }:
    let
      # Import centrally managed settings and versions
      settings = import ./core/settings.nix;
      versions = import ./core/versions.nix;

      inherit (settings) username;

      # Repo root as a Nix store path — works in pure eval mode on any machine.
      dotfilesPath = "${dotfiles-root}";

      # The argument set every module receives, in the system configuration
      # (specialArgs) and in home-manager (extraSpecialArgs) alike.
      # isDarwin is passed explicitly rather than inferred from dotfilesPath
      # (which is the same store path on every platform, so it carries no
      # platform information to infer from).
      #
      # `user` is the local account name to manage. It is settings.username at
      # every call site except the darwin host, whose account is the invoking
      # user (see darwinConfigurations.mac).
      mkSpecialArgs =
        {
          hostname,
          user,
          isDarwin,
        }:
        {
          inherit
            inputs
            hostname
            versions
            settings
            dotfilesPath
            isDarwin
            ;
          username = user;
          isLinux = !isDarwin;
          isContainer = false;
          homeDirectory = "${
            if isDarwin then settings.homeDirectories.darwin else settings.homeDirectories.linux
          }/${user}";
        };

      # Shared Home Manager setup block.
      mkHomeManagerBlock = hostname: isDarwinHost: user: {
        home-manager = {
          useGlobalPkgs = true;
          useUserPackages = true;
          # home-manager refuses to replace a file it did not create. On a first
          # activation that aborts the whole run — a Jamf-managed ~/.zshrc is
          # enough to stop it. Moving the original aside keeps activation
          # idempotent and leaves the previous file recoverable.
          backupFileExtension = "hm-bak";
          extraSpecialArgs = mkSpecialArgs {
            inherit hostname user;
            isDarwin = isDarwinHost;
          };
          users.${user} = import ./modules/home;
        };
      };

      # `baseModules` defaults to the shared NixOS module set (./modules/nixos)
      # used by every label-disk host (p1/x1/g2/proart). The Threadripper
      # workstation (tr) imports the same shared modules from ./hosts/tr except
      # the label-based filesystems (it boots from an mdadm RAID0 by UUID) and
      # k3s, so it passes `baseModules = [ ]` and relies on `extraModules`.
      mkNixosSystem =
        {
          hostname,
          baseModules ? [ ./modules/nixos ],
          extraModules ? [ ],
        }:
        nixpkgs.lib.nixosSystem {
          system = settings.system.linux;
          specialArgs = mkSpecialArgs {
            inherit hostname;
            user = username;
            isDarwin = false;
          };
          modules = [
            { nixpkgs.pkgs = mkPkgs settings.system.linux; }
          ]
          ++ baseModules
          ++ [
            disko.nixosModules.disko
            sops-nix.nixosModules.sops
            home-manager.nixosModules.home-manager
            (mkHomeManagerBlock hostname false username)
          ]
          ++ extraModules;
        };

      # `user` overrides the local account name for hosts where it differs from
      # settings.username (work machines, shared laptops).
      mkDarwinSystem =
        {
          hostname,
          user ? username,
          extraModules ? [ ],
        }:
        darwin.lib.darwinSystem {
          system = settings.system.darwin;
          specialArgs = mkSpecialArgs {
            inherit hostname user;
            isDarwin = true;
          };
          modules = [
            { nixpkgs.pkgs = mkPkgs settings.system.darwin; }
            ./modules/darwin
            home-manager.darwinModules.home-manager
            (mkHomeManagerBlock hostname true user)
          ]
          ++ extraModules;
        };

      # nixpkgs with overlays and allowUnfree, instantiated once per system and shared by every
      # host (and the devShell) of that system: importing nixpkgs is the bulk of an evaluation, and
      # five NixOS hosts plus darwin used to import it eight times.
      pkgsFor = nixpkgs.lib.genAttrs [ settings.system.linux settings.system.darwin "aarch64-linux" ] (
        system:
        import nixpkgs {
          inherit system;
          config.allowUnfree = true;
          overlays = import ./overlays;
        }
      );
      mkPkgs = system: pkgsFor.${system};

      # Container images (nix/images): one Nix definition for the Docker image family that replaces
      # dockers/*.Dockerfile. Built natively per architecture (CI runs one job per image per arch).
      imageSystems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      mkImages =
        system:
        import ./images {
          inherit
            inputs
            settings
            mkSpecialArgs
            dotfilesPath
            ;
          inherit (nixpkgs) lib;
          pkgs = mkPkgs system;
        };

      nixosHosts = {
        p1.hostname = "thinkpad-p1-gen5";
        x1.hostname = "thinkpad-x1-gen9";
        g2.hostname = "hp-dragonfly-g2";
        # AMD Ryzen AI Max+ 395 / Radeon 8060S, 128 GB, Hyprland
        proart.hostname = "proart";
        # AMD Ryzen Threadripper 3990X, 251 GB RAM, dual Intel X710 10GbE bonded LACP, NVIDIA RTX 2070,
        # NVMe RAID0. hosts/tr/default.nix imports the shared modules itself (all but the label-based
        # filesystems and k3s).
        tr = {
          hostname = "desk-threadripper";
          baseModules = [ ];
        };
      };
    in
    {
      # macOS Apple Silicon: one configuration for every Mac. Nothing else differs
      # between machines, so the account to manage is taken from the invoking user
      # (`USER`, readable only under `--impure`, which nix/setup and nix-update pass).
      # Pure evaluation (CI, `nix flake check`, Linux) falls back to settings.username.
      darwinConfigurations.mac =
        let
          envUser = builtins.getEnv "USER";
        in
        mkDarwinSystem {
          hostname = "mac";
          user = if envUser == "" || envUser == "root" then username else envUser;
        };

      # NixOS Configurations — short attribute name (= ./hosts/<name>), full real hostname.
      # Adding a host: create hosts/<name>/ (default.nix importing hardware.nix and disk.nix) and add
      # one entry to nixosHosts. A host that imports the shared modules itself (tr) sets
      # `baseModules = [ ]` instead of the ./modules/nixos default.
      nixosConfigurations = builtins.mapAttrs (
        name: host:
        mkNixosSystem (
          {
            inherit (host) hostname;
            extraModules = [ (./hosts + "/${name}") ];
          }
          // nixpkgs.lib.optionalAttrs (host ? baseModules) { inherit (host) baseModules; }
        )
      ) nixosHosts;

      # Cheap per-host checks for `nix flake check`: every host's disko script must build (partitioning,
      # RAID, swap and label names are exactly what the installer runs). The toplevels are evaluated by
      # flake check itself and their invariants are modules/nixos/core/invariants.nix assertions.
      checks.x86_64-linux =
        nixpkgs.lib.mapAttrs' (
          name: _:
          nixpkgs.lib.nameValuePair "disko-${name}"
            self.nixosConfigurations.${name}.config.system.build.diskoScript
        ) nixosHosts
        // {
          plain-mirror-migration = import ./modules/home/dotfiles/checks.nix {
            pkgs = mkPkgs settings.system.linux;
            inherit home-manager settings;
          };
          # core/devenv-common.nix / devenv-host.nix layers vs the container-only lists in images/<name>.nix.
          devenv-layers =
            let
              images = mkImages settings.system.linux;
              hostConfigs = map (h: self.nixosConfigurations.${h}.config) (builtins.attrNames nixosHosts) ++ [
                self.darwinConfigurations.mac.config
              ];
            in
            import ./images/checks.nix {
              pkgs = mkPkgs settings.system.linux;
              inherit (nixpkgs) lib;
              inherit (images) devenv;
              imageSets = images.sets;
              hostPackageLists = nixpkgs.lib.concatMap (cfg: [
                cfg.environment.systemPackages
                cfg.home-manager.users.${username}.home.packages
              ]) hostConfigs;
            };
        };

      # Add standard formatter (nixfmt; the old nixfmt-rfc-style name is a deprecated alias)
      formatter = nixpkgs.lib.genAttrs [
        "x86_64-linux"
        "aarch64-darwin"
      ] (system: (mkPkgs system).nixfmt);

      # No hand-written packages any more: both that used to live in nix/pkgs/ are in nixpkgs now
      # (see overlays/default.nix for why each local copy was dropped). The one output is disko's
      # CLI, re-exported at the version flake.lock pins so `make nix/install/nixos` can `nix run` it
      # from the installer ISO without a second, unpinned fetch.
      # The container images (packages.<system>.image-<name>, see images/default.nix) come first.
      packages = nixpkgs.lib.recursiveUpdate (nixpkgs.lib.genAttrs imageSystems (
        system:
        nixpkgs.lib.mapAttrs' (n: v: nixpkgs.lib.nameValuePair "image-${n}" v) (mkImages system).images
      )) { x86_64-linux.disko = disko.packages.x86_64-linux.disko; };

      # Development shells for repository management
      devShells = nixpkgs.lib.genAttrs [ "x86_64-linux" "aarch64-darwin" ] (
        system:
        let
          pkgs = mkPkgs system;
        in
        {
          default = pkgs.mkShell {
            name = "dotfiles-shell";
            buildInputs = with pkgs; [
              nixfmt
              statix # Lints and suggestions for the Nix language
              deadnix # Find and remove unused code in .nix source files
              git
            ];
            shellHook = ''
              echo "❄️ Welcome to the dotfiles development shell ❄️"
              echo "Tools available:"
              echo "  - nixfmt: Format Nix files"
              echo "  - statix: Lint Nix files (run 'statix check')"
              echo "  - deadnix: Find unused code (run 'deadnix .')"
            '';
          };
        }
      );
    };
}
