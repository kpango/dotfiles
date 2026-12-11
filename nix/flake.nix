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
      nixpkgs,
      darwin,
      home-manager,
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
      pkgsFor = nixpkgs.lib.genAttrs [ settings.system.linux settings.system.darwin ] (
        system:
        import nixpkgs {
          inherit system;
          config.allowUnfree = true;
          overlays = import ./overlays;
        }
      );
      mkPkgs = system: pkgsFor.${system};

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

      # NixOS Configurations — short attribute name, full real hostname
      nixosConfigurations = {
        p1 = mkNixosSystem {
          hostname = "thinkpad-p1-gen5";
          extraModules = [ ./hosts/p1 ];
        };
        x1 = mkNixosSystem {
          hostname = "thinkpad-x1-gen9";
          extraModules = [ ./hosts/x1 ];
        };
        g2 = mkNixosSystem {
          hostname = "hp-dragonfly-g2";
          extraModules = [ ./hosts/g2 ];
        };
        # proart — AMD Ryzen AI Max+ 395 / Radeon 8060S, 128 GB, Hyprland
        proart = mkNixosSystem {
          hostname = "proart";
          extraModules = [ ./hosts/proart ];
        };

        # ── Threadripper workstation (tr) ────────────────────────────────────
        # AMD Ryzen Threadripper 3990X, 251 GB RAM
        # Dual Intel X710 10GbE bonded LACP, NVIDIA GPU, NVMe RAID0
        # hosts/tr/default.nix imports the shared modules itself (all but the
        # label-based filesystems and k3s), so this passes baseModules = [ ]
        # instead of the ./modules/nixos default.
        tr = mkNixosSystem {
          hostname = "desk-threadripper";
          baseModules = [ ];
          extraModules = [ ./hosts/tr ];
        };
      };

      # Add standard formatter (nixfmt; the old nixfmt-rfc-style name is a deprecated alias)
      formatter = nixpkgs.lib.genAttrs [
        "x86_64-linux"
        "aarch64-darwin"
      ] (system: nixpkgs.legacyPackages.${system}.nixfmt);

      # No `packages` output: there are no hand-written packages any more. Both
      # that used to live in nix/pkgs/ are in nixpkgs now — see overlays/default.nix
      # for why each local copy was dropped.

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
