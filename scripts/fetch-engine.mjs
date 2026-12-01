// Baixa o motor (baresip) do ULTIMO build bem-sucedido no GitHub Actions e
// extrai em ./engine. O motor nao fica no repo (e grande e por plataforma);
// em dev voce roda `npm run engine:fetch`, no instalador ele vem embutido.
//
// Requer o GitHub CLI (gh) logado: https://cli.github.com  +  `gh auth login`.
import { execFileSync } from "node:child_process";
import { existsSync, rmSync, mkdirSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const REPO = "ricardogerst-design/impactos-softphone";
const WORKFLOW = "build-engine-windows";
const ARTIFACT = "baresip-windows";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const engineDir = join(root, "engine");

// Acha o gh no PATH ou no caminho padrao do Windows.
function gh(args) {
  const candidates = ["gh", "C:/Program Files/GitHub CLI/gh.exe"];
  let lastErr;
  for (const bin of candidates) {
    try {
      return execFileSync(bin, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      lastErr = e;
      if (e.code === "ENOENT") continue; // tenta o proximo candidato
      throw e;
    }
  }
  throw new Error(
    "gh CLI nao encontrado. Instale o GitHub CLI e rode `gh auth login`.\n" + (lastErr?.message || "")
  );
}

console.log("> Procurando o ultimo build bem-sucedido do motor...");
const runs = JSON.parse(
  gh(["run", "list", "--repo", REPO, "--workflow", WORKFLOW, "--status", "success", "--limit", "1", "--json", "databaseId,headSha,createdAt"])
);
if (!runs.length) {
  console.error("Nenhum build bem-sucedido encontrado. Rode o workflow em Actions e tente de novo.");
  process.exit(1);
}
const run = runs[0];
console.log(`> Run ${run.databaseId} (${run.headSha?.slice(0, 7)} em ${run.createdAt})`);

if (existsSync(engineDir)) rmSync(engineDir, { recursive: true, force: true });
mkdirSync(engineDir, { recursive: true });

console.log(`> Baixando artifact "${ARTIFACT}"...`);
gh(["run", "download", String(run.databaseId), "--repo", REPO, "-n", ARTIFACT, "-D", engineDir]);

const files = readdirSync(engineDir);
if (!files.includes("baresip.exe")) {
  console.error("Baixou, mas nao achei baresip.exe no artifact. Conteudo:", files);
  process.exit(1);
}
console.log(`> Motor pronto em ${engineDir}`);
console.log(`  (${files.length} itens, incluindo baresip.exe)`);
