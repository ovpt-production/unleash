# Contribuer à OVPT Unleash

Merci de votre intérêt. Le dépôt public contient le code Rust du produit (`crates/`), l'interface web/GUI (`apps/gui-renderer/`), les schémas de contrats embarqués (`.claude/schemas/`, `.claude/examples/`, `.claude/catalog/operations.json`) et la documentation opérationnelle (`docs/`).

## Avant de coder

1. Lire [`README.md`](README.md) et la [carte de la documentation](docs/README.md) (ainsi que le [guide Quickstart](docs/quickstart.md) et la [politique de sécurité](SECURITY.md)).
2. Consulter les schémas et exemples de contrats concernés dans `.claude/schemas/`, `.claude/examples/` et [`.claude/catalog/operations.json`](.claude/catalog/operations.json) avant de modifier une opération ou un contrat IPC.
3. Respecter la toolchain et les garde-fous versionnés du dépôt : [`rust-toolchain.toml`](rust-toolchain.toml), [`rustfmt.toml`](rustfmt.toml), [`clippy.toml`](clippy.toml), [`deny.toml`](deny.toml) et les contrôles définis dans [`.github/workflows/ci.yml`](.github/workflows/ci.yml).
4. Pour développer ou recetter la GUI, la TUI ou la CLI, amorcer une [base de développement](README.md#base-de-développement) via [`Makefile`](Makefile) (`make quickstart` ou `make build && make seed`) plutôt que de peupler une base à la main.

## Proposer un changement

- Une branche par changement, commits au format [Conventional Commits](https://www.conventionalcommits.org/fr/) décrivant clairement le périmètre et les exigences associées.
- Les contrôles de la [CI](.github/workflows/ci.yml) doivent passer : `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets --locked -- -D warnings`, tests Cargo, `cargo doc --no-deps`, `cargo deny check`, contrôles frontend (`pnpm --dir apps/gui-renderer run format:check`, `typecheck`, `lint`, `test`, `build`), cohérence SBOM (`python3 -B tools/generate_sbom.py --check`) et contrôles documentaires (`python3 -B tools/test_docs_and_examples.py`).
- Quand le poste n'exécute pas Rust nativement, passer ces contrôles par le [banc Docker](tools/bench/README.md) : image reproductible, conteneur sans réseau, un journal par contrôle. Un contrôle non exécuté est signalé comme tel, jamais annoncé passé.
- Un changement de contrat met à jour les schémas/exemples associés (`.claude/schemas/`, `.claude/examples/`) et la suite de tests correspondante dans le même changement, puis vérifie [`tools/test_docs_and_examples.py`](tools/test_docs_and_examples.py).
- Les contributions sont acceptées sous la [licence Apache-2.0](LICENSE) du projet (section 5 de la licence). La mention `Signed-off-by` est facultative.

## Assembler un paquet source candidat

L'export Git de cette révision inclut les schémas embarqués, les exemples et les outils de qualification et de packaging (`tools/`, `qualification/`).

Utiliser le SHA complet du commit et un répertoire de métadonnées préparé pour ce SHA (voir [`tools/generate_sbom.py`](tools/generate_sbom.py) et [`qualification/packaging/sbom.cdx.json`](qualification/packaging/sbom.cdx.json)). Ce répertoire contient `sbom.source-candidate.cdx.json`, `THIRD-PARTY-LICENSES.candidate` et `source-lock-graph.json`. Choisir un chemin de sortie neuf dont le répertoire parent existe.

Le générateur de métadonnées renseigne ce SHA dans `metadata.component.version` du SBOM CycloneDX, dans le champ `commit` du graphe et en première ligne des notices sous la forme `OVPT Unleash source candidate <SHA>`. La table `lock_sha256` du graphe contient le chemin relatif et l'empreinte de chaque `Cargo.lock` et `pnpm-lock.yaml` archivé. Utiliser les métadonnées préparées pour l'artefact conformément aux gates de dépendances et de packaging ([`deny.toml`](deny.toml) et [`.github/workflows/release-package.yml`](.github/workflows/release-package.yml)).

Depuis un checkout du dépôt, avec Python 3.9 ou supérieur, lancer la commande suivante ([`tools/source-package.py`](tools/source-package.py)) :

```sh
python3 tools/source-package.py "$commit" "$output" --inputs "$metadata"
```

Après une sortie 0, utiliser `source-package-receipt.json` pour vérifier l'empreinte de l'archive. Le reçu lie le SHA du commit à cette empreinte et à celles des verrous et des pièces embarquées. La construction du produit et la qualification de distribution suivent les workflows [`.github/workflows/ci.yml`](.github/workflows/ci.yml) et [`.github/workflows/release-package.yml`](.github/workflows/release-package.yml).

## Marques

Le code est sous Apache-2.0 ; les noms « OVPT » et « OVPT Unleash » et leurs logos ne sont pas concédés par cette licence (section 6 Apache-2.0). Un fork redistribué doit porter un autre nom et ne pas laisser croire à une distribution officielle. Voir [`docs/TRADEMARKS.md`](docs/TRADEMARKS.md) pour la clause complète de non-affiliation (notamment vis-à-vis d'Unleash AS / `getunleash.io`) et le statut de vérification d'antériorité (`COMP-008` / `EXT-OSS`).
