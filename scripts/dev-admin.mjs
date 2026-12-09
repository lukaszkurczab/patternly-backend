import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile, access } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { createServer } from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildLocalAdminEnvironment, isLocalAdminApiReady, LOCAL_ADMIN_CONTRACT, LOCAL_ADMIN_WEB_ARGUMENTS } from "./localAdminEnvironment.mjs";
const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 12)) {
  console.error("Lokalny backend wymaga Node.js 22.12+. Wybierz aktualny zainstalowany Node przed uruchomieniem npm run dev:admin.");
  process.exit(1);
}
const { initializeApp, deleteApp } = await import("firebase-admin/app");
const { getAuth } = await import("firebase-admin/auth");

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const local = resolve(root, ".local/admin");
const data = resolve(local, "data");
const { project, authEmulatorHost: authHost, firestoreEmulatorHost: firestoreHost, webOrigin, apiOrigin } = LOCAL_ADMIN_CONTRACT;
const credentialsPath = resolve(local, "credentials.json");
const children = [];
let stopping = false;
let app;
let release;
let legalFixtureDirectory;
const stopped = new Promise((done) => { release = done; });
function requestStop(code = 0, error) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  if (error) console.error(error.message);
  release();
}
process.on("SIGINT", () => requestStop());
process.on("SIGTERM", () => requestStop());
process.on("SIGHUP", () => requestStop());
const ensureRunning = () => { if (stopping) throw new Error("local_admin_start_cancelled"); };

async function assertFree(port) {
  await new Promise((done, reject) => {
    const server = createServer();
    server.once("error", () => reject(new Error(`Port ${port} jest zajęty. Nie zatrzymano istniejącego procesu.`)));
    server.listen(port, "127.0.0.1", () => server.close(done));
  });
}
async function waitFor(url, ready = (response) => response.ok) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    ensureRunning();
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (await ready(response)) return;
    } catch {}
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Error(`Nie uruchomiono lokalnej usługi: ${url}`);
}
async function waitForApi(url) {
  await waitFor(url, async (response) => {
    try { return isLocalAdminApiReady(response.status, await response.json()); } catch { return false; }
  });
}
// Publishes the vault work plan (when present) to this launcher's emulator only; failure never blocks the panel.
async function publishProgramPlan(environment) {
  const planPath = resolve(homedir(), "Desktop/Vaults/Patternly/Ogólne/Stan prac/programPlan.json");
  try { await access(planPath); } catch { console.warn("Plan prac: brak programPlan.json w sejfie; zakładka pokaże stan pusty."); return; }
  ensureRunning();
  const code = await new Promise((done) => {
    const child = spawn(process.execPath, ["scripts/publishProgramPlan.mjs", planPath], { cwd: root, stdio: "inherit",
      env: { ...process.env, FIRESTORE_EMULATOR_HOST: environment.FIRESTORE_EMULATOR_HOST, FIREBASE_PROJECT_ID: environment.FIREBASE_PROJECT_ID } });
    child.once("error", () => done(1));
    child.once("exit", (exitCode) => done(exitCode ?? 1));
  });
  if (code !== 0) console.warn("Plan prac: nie opublikowano planu w emulatorze (panel pokaże błąd lub stan pusty).");
}
function start(name, command, args, options) {
  ensureRunning();
  const child = spawn(command, args, { stdio: "inherit", detached: process.platform !== "win32", ...options });
  children.push({ name, child });
  child.once("error", (error) => requestStop(1, error));
  child.once("exit", (code, signal) => {
    if (!stopping) requestStop(1, new Error(`${name} zakończył się nieoczekiwanie (${code ?? signal}).`));
  });
  return child;
}
async function stopChild({ name, child }) {
  if (child.exitCode !== null || child.signalCode || !child.pid) return;
  await new Promise((done) => {
    const timer = setTimeout(() => {
      console.error(`${name}: przekroczono czas zamykania; dane emulatorów mogą wymagać sprawdzenia.`);
      process.exitCode = 1;
      if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    }, name === "Firebase" ? 30000 : 5000);
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (name === "Firebase" && code !== 0) {
        console.error("Firebase nie potwierdził poprawnego zakończenia eksportu.");
        process.exitCode = 1;
      }
      done();
    });
    child.kill(name === "Firebase" ? "SIGINT" : "SIGTERM");
  });
}
function javaEnvironment() {
  const env = { ...process.env };
  const major = () => {
    const result = spawnSync("java", ["-version"], { env, encoding: "utf8" });
    return Number(`${result.stderr || ""}${result.stdout || ""}`.match(/version "(\d+)/)?.[1] || 0);
  };
  if (major() < 21 && process.platform === "darwin") {
    const result = spawnSync("/usr/libexec/java_home", ["-v", "21+"], { encoding: "utf8" });
    if (result.status === 0) {
      env.JAVA_HOME = result.stdout.trim();
      env.PATH = `${env.JAVA_HOME}/bin:${env.PATH}`;
    }
  }
  if (major() < 21) throw new Error("Emulatory wymagają Java 21+. Ustaw JAVA_HOME i PATH na zainstalowany JDK.");
  return env;
}
async function credentials(hasData) {
  let value;
  try { value = JSON.parse(await readFile(credentialsPath, "utf8")); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (hasData) throw new Error(`Zachowano dane emulatorów, ale brakuje ${credentialsPath}. Przywróć plik konta; nie zmieniono hasła.`);
    value = { email: "admin@local.patternly.test", password: randomBytes(24).toString("base64url") };
    await writeFile(credentialsPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  }
  if (value.email !== "admin@local.patternly.test" || typeof value.password !== "string" || value.password.length < 20) {
    throw new Error(`Niepoprawny plik lokalnego konta: ${credentialsPath}. Nie został nadpisany.`);
  }
  await chmod(credentialsPath, 0o600);
  return value;
}

try {
  const emulatorEnvironment = javaEnvironment();
  await Promise.all([29199, 28181, 24410, 24510, 9152, 28080, 25173].map(assertFree));
  await mkdir(local, { recursive: true, mode: 0o700 });
  await chmod(local, 0o700);
  let hasData = false;
  try { await access(data); hasData = true; }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if (hasData) {
    try { await access(resolve(data, "firebase-export-metadata.json")); }
    catch { throw new Error(`Niekompletny eksport w ${data}. Start przerwany bez nadpisywania danych.`); }
  }
  const admin = await credentials(hasData);
  start("Firebase", "firebase", ["emulators:start", "--config", "firebase.admin-local.json", "--project", project,
    "--only", "auth,firestore", ...(hasData ? ["--import", data] : []), "--export-on-exit", data], { cwd: root, env: emulatorEnvironment });
  await waitFor(`http://${authHost}/`);
  await waitFor(`http://${firestoreHost}/`, (response) => response.status < 500);
  ensureRunning();
  // Provision only this launcher's emulator account; never use ambient cloud credentials.
  process.env.FIREBASE_AUTH_EMULATOR_HOST = authHost;
  process.env.FIRESTORE_EMULATOR_HOST = firestoreHost;
  app = initializeApp({ projectId: project }, "local-admin-launcher");
  const auth = getAuth(app);
  try {
    const existing = await auth.getUserByEmail(admin.email);
    if (!existing.emailVerified || existing.disabled) {
      await auth.updateUser(existing.uid, { emailVerified: true, disabled: false });
    }
  } catch (error) {
    if (error.code !== "auth/user-not-found") throw error;
    ensureRunning();
    await auth.createUser({ email: admin.email, password: admin.password, emailVerified: true });
  }
  const adminContentRoot = resolve(process.env.PATTERNLY_ADMIN_CONTENT_ROOT ?? resolve(root, "../patternly-content/dist/current"));
  let adminContentReleaseId = process.env.PATTERNLY_ADMIN_CONTENT_RELEASE_ID;
  if (!adminContentReleaseId) {
    try {
      const pointer = JSON.parse(await readFile(join(adminContentRoot, "current.json"), "utf8"));
      if (typeof pointer.releaseId !== "string" || !/^patternly-local-[a-f0-9]{20}$/u.test(pointer.releaseId)) throw new Error("current_generated_release_pointer_invalid");
      adminContentReleaseId = pointer.releaseId;
    } catch (error) {
      if (error?.code === "ENOENT") throw new Error(`generated_current_content_missing: run (cd ../patternly-content && npm run content:build-release)`, { cause: error });
      throw error;
    }
  }
  const environment = buildLocalAdminEnvironment(process.env, {
    adminEmail: admin.email,
    adminContentRoot,
    adminContentReleaseId,
  });
  start("API", process.execPath, ["--import", "tsx", "src/index.ts"], { cwd: root, env: environment });
  await waitForApi(`${apiOrigin}/ready`);
  await publishProgramPlan(environment);
  // Same test-only public legal artifact as patternly-web's dev:local; removed again on exit.
  const webRoot = resolve(root, "../patternly-web");
  const { createAppProducedPublicLegalTestArtifact } = await import(pathToFileURL(resolve(webRoot, "scripts/publicLegalTestArtifact.mjs")).href);
  const legalArtifact = createAppProducedPublicLegalTestArtifact();
  legalFixtureDirectory = await mkdtemp(join(tmpdir(), "patternly-public-legal-admin-"));
  const legalFixturePath = join(legalFixtureDirectory, "public-legal.json");
  await writeFile(legalFixturePath, `${JSON.stringify(legalArtifact, null, 2)}\n`, { mode: 0o600 });
  ensureRunning();
  start("Web", process.execPath, LOCAL_ADMIN_WEB_ARGUMENTS, {
    cwd: webRoot, env: { ...environment, VITE_ADMIN_FIREBASE_API_KEY: "local-admin-key",
      VITE_ADMIN_FIREBASE_AUTH_DOMAIN: "localhost", VITE_ADMIN_FIREBASE_PROJECT_ID: project,
      VITE_ADMIN_FIREBASE_APP_ID: "local-admin", VITE_ADMIN_API_ORIGIN: apiOrigin,
      VITE_ADMIN_AUTH_EMULATOR_ORIGIN: `http://${authHost}`,
      PATTERNLY_PUBLIC_LEGAL_ARTIFACT_PATH: legalFixturePath,
      PATTERNLY_PUBLIC_LEGAL_EXPECTED_FINGERPRINT: legalArtifact.sourceFingerprint },
  });
  await waitFor(`${webOrigin}/admin`);
  console.log(`\nPanel: ${webOrigin}/admin\nKonto lokalne: ${credentialsPath}\nCtrl+C zatrzymuje usługi i zapisuje dane emulatorów.\n`);
  await stopped;
} catch (error) {
  if (!stopping) requestStop(1, error);
} finally {
  stopping = true;
  for (const child of children.reverse()) await stopChild(child);
  if (app) await deleteApp(app);
  if (legalFixtureDirectory) await rm(legalFixtureDirectory, { recursive: true, force: true });
}
