import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import {
  existsSync,
  mkdirSync,
  copyFileSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function fail(message) {
  throw new Error(message);
}

function readCargoPackageVersion(content, label) {
  const sectionMatch = content.match(/\[package\][\s\S]*?(?=\n\[|$)/);
  const section = sectionMatch ? sectionMatch[0] : content;
  const match = section.match(/^version\s*=\s*"([^"]+)"/m);
  if (!match) fail(`Versao nao encontrada em ${label}`);
  return match[1];
}

function readCargoLockVersion(content, crateName) {
  const pattern = new RegExp(`name = "${crateName}"\\r?\\nversion = "([^"]+)"`);
  const match = content.match(pattern);
  if (!match) fail(`Versao de ${crateName} nao encontrada em Cargo.lock`);
  return match[1];
}

let tmpRoot = '';

try {
  const conf = JSON.parse(readFileSync(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'));
  const version = conf.version;
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const cargoVersion = readCargoPackageVersion(
    readFileSync(join(root, 'src-tauri', 'Cargo.toml'), 'utf8'),
    'Cargo.toml',
  );
  const cargoLockVersion = readCargoLockVersion(
    readFileSync(join(root, 'src-tauri', 'Cargo.lock'), 'utf8'),
    'portalguard-local',
  );

  const versionChecks = [
    ['package.json', pkg.version],
    ['src-tauri/Cargo.toml', cargoVersion],
    ['src-tauri/Cargo.lock', cargoLockVersion],
  ];
  for (const [label, value] of versionChecks) {
    if (value !== version) {
      fail(`Versoes divergentes: tauri.conf.json=${version}, ${label}=${value}`);
    }
  }

  const baseName = `PortalGuard-Local-${version}`;
  const nsisDir = join(root, 'src-tauri', 'target', 'release', 'bundle', 'nsis');
  if (!existsSync(nsisDir)) {
    fail('Pasta do instalador nao encontrada. Rode antes: npx tauri build');
  }
  const setupFile = readdirSync(nsisDir).find(
    (f) => f.includes(`_${version}_`) && f.endsWith('-setup.exe'),
  );
  if (!setupFile) {
    fail(`Instalador da versao ${version} nao encontrado em ${nsisDir}`);
  }

  const outDir = join(root, 'Instalador');
  const setupName = `${baseName}-Setup.exe`;
  const readmeName = 'LEIA-ME.txt';
  const zipName = `${baseName}.zip`;
  const sumsName = 'SHA256SUMS.txt';

  tmpRoot = join(root, '.release-stage');
  const stageDir = join(tmpRoot, baseName);
  const verifyDir = join(tmpRoot, '.zip-verify');
  rmSync(tmpRoot, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });

  const sourceSetup = join(nsisDir, setupFile);
  const sourceHash = sha256File(sourceSetup);
  const stagedSetup = join(stageDir, setupName);
  copyFileSync(sourceSetup, stagedSetup);

  const stagedHash = sha256File(stagedSetup);
  if (stagedHash !== sourceHash) {
    fail(`Falha de integridade ao copiar o instalador: origem=${sourceHash}, copia=${stagedHash}`);
  }

  const readme = `${baseName} - Instalador para Windows
==================================================

INSTALACAO
1. Se baixou o .zip, extraia primeiro (botao direito > Extrair tudo).
2. Execute "${setupName}" (se o Windows pedir, clique em Sim na tela de
   Controle de Conta de Usuario).
3. Siga o assistente e marque "Executar PortalGuard Local" ao finalizar.
4. O programa fica no Menu Inicio e pode ser fixado na area de trabalho.

ONDE FICAM OS DADOS
- Banco de dados, fotos e documentos: C:\\ProgramData\\PortalGuard
- Acesso pelo navegador: http://127.0.0.1:<porta> (aberto pelo programa)

DESINSTALACAO
- Configuracoes do Windows > Aplicativos > PortalGuard Local > Desinstalar
- Ao desinstalar, todo o conteudo do programa e removido, inclusive
  C:\\ProgramData\\PortalGuard. Faca backup antes se quiser manter os dados.

REQUISITOS
- Windows 10 ou 11 64 bits
- Nao precisa de internet: o Microsoft Edge WebView2 Runtime ja vem
  embutido no instalador
`;

  writeFileSync(join(stageDir, readmeName), readme, 'utf8');

  const zipPath = join(tmpRoot, zipName);
  const compressCmd = `Compress-Archive -Force -LiteralPath '${stageDir}' -DestinationPath '${zipPath}'`;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', compressCmd], { stdio: 'inherit' });

  const zipSha = sha256File(zipPath);
  const extractCmd = `Expand-Archive -Force -LiteralPath '${zipPath}' -DestinationPath '${verifyDir}'`;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', extractCmd], { stdio: 'inherit' });

  const extractedSetup = join(verifyDir, baseName, setupName);
  if (!existsSync(extractedSetup)) {
    fail('Instalador nao encontrado dentro do ZIP gerado');
  }
  const extractedHash = sha256File(extractedSetup);
  if (extractedHash !== sourceHash) {
    fail(`Falha de integridade no instalador extraido do ZIP: origem=${sourceHash}, zip=${extractedHash}`);
  }
  const extractedReadme = join(verifyDir, baseName, readmeName);
  if (!existsSync(extractedReadme)) {
    fail('LEIA-ME.txt nao encontrado dentro do ZIP gerado');
  }

  const sums = [
    `${sourceHash}  ${setupName}`,
    `${zipSha}  ${zipName}`,
    '',
  ].join('\n');

  // So substitui a pasta Instalador depois que todas as verificacoes passam.
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const finalSetup = join(outDir, setupName);
  const finalZip = join(outDir, zipName);
  copyFileSync(stagedSetup, finalSetup);
  copyFileSync(zipPath, finalZip);
  writeFileSync(join(outDir, readmeName), readme, 'utf8');
  writeFileSync(join(outDir, sumsName), sums, 'utf8');

  if (sha256File(finalSetup) !== sourceHash) {
    fail('Falha de integridade no instalador copiado para Instalador/');
  }
  if (sha256File(finalZip) !== zipSha) {
    fail('Falha de integridade no ZIP copiado para Instalador/');
  }

  rmSync(tmpRoot, { recursive: true, force: true });
  tmpRoot = '';

  console.log('Release gerada em:', outDir);
  console.log(' -', setupName);
  console.log(' -', readmeName);
  console.log(' -', zipName, '(contem pasta', baseName + ')');
  console.log(' -', sumsName);
  console.log('SHA-256:', setupName, '=', sourceHash);
  console.log('SHA-256:', zipName, '=', zipSha);
} catch (err) {
  if (tmpRoot) {
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  console.error('ERRO ao empacotar release:', err.message);
  process.exit(1);
}
