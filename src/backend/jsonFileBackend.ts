import { exec } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type {
  EcucInstances,
  EcucSchema,
  ProjectBackend,
  ReparseResult,
  SaveResult,
  SemanticOp,
} from "./types.js";

const execAsync = promisify(exec);

export interface JsonFileBackendOptions {
  projectName?: string;
  schemaPath: string;
  instancesPath: string;
  /** Optional output path when you want writes to go to a separate file instead of overwriting instancesPath */
  outputPath?: string;
  /** Optional shell command executed after saving JSON to write changes back to ARXML (receives AUTOSAR_INSTANCES_FILE, AUTOSAR_OPS_FILE) */
  writebackCmd?: string;
  /** Optional shell command to re-run ARXML -> JSON parser (e.g. `python3 parse_ecuc.py project.json`) */
  parseCmd?: string;
  /** Working directory for writebackCmd / parseCmd (defaults to instancesPath parent dir) */
  cmdCwd?: string;
  /** If true and parseCmd is set, automatically run parseCmd after save() + writebackCmd */
  reparseAfterSave?: boolean;
  readOnly?: boolean;
}

function sha1(content: string): string {
  return crypto.createHash("sha1").update(content, "utf8").digest("hex");
}

/**
 * ProjectBackend backed by canonical JSON files (`schema.json` + `instances.json`),
 * with optional writeback (`writebackCmd`) and re-parse (`parseCmd`) hooks so edits
 * round-trip through your company's ARXML <-> JSON pipeline cleanly without polluting MCP stdout.
 */
export class JsonFileBackend implements ProjectBackend {
  readonly projectName: string;
  readonly readOnly: boolean;
  readonly watchPaths: string[];
  private readonly schemaPath: string;
  private readonly instancesPath: string;
  private readonly outputPath: string;
  private readonly writebackCmd?: string;
  private readonly parseCmd?: string;
  private readonly cmdCwd: string;
  private readonly reparseAfterSave: boolean;

  constructor(options: JsonFileBackendOptions) {
    this.schemaPath = path.resolve(options.schemaPath);
    this.instancesPath = path.resolve(options.instancesPath);
    this.outputPath = path.resolve(options.outputPath ?? options.instancesPath);
    this.projectName = options.projectName ?? path.basename(path.dirname(this.instancesPath));
    this.readOnly = options.readOnly ?? false;
    this.writebackCmd = options.writebackCmd;
    this.parseCmd = options.parseCmd;
    this.cmdCwd = path.resolve(options.cmdCwd ?? path.dirname(this.instancesPath));
    this.reparseAfterSave = Boolean(options.reparseAfterSave);
    this.watchPaths = [this.instancesPath, this.schemaPath];
  }

  async load(): Promise<{
    schema: EcucSchema;
    instances: EcucInstances;
    revision: string;
  }> {
    const [schemaRaw, instancesRaw] = await Promise.all([
      fs.readFile(this.schemaPath, "utf8"),
      fs.readFile(this.instancesPath, "utf8"),
    ]);

    const schema = JSON.parse(schemaRaw) as EcucSchema;
    const instances = JSON.parse(instancesRaw) as EcucInstances;
    const revision = sha1(instancesRaw).slice(0, 12);

    return { schema, instances, revision };
  }

  async getDiskRevision(): Promise<string | undefined> {
    try {
      const raw = await fs.readFile(this.instancesPath, "utf8");
      return sha1(raw).slice(0, 12);
    } catch {
      return undefined;
    }
  }

  async reparse(): Promise<ReparseResult> {
    if (!this.parseCmd) {
      throw new Error("No --parse-cmd configured. Pass --parse-cmd '<your ARXML->JSON command>' to enable reparse.");
    }
    const t0 = Date.now();
    // Always capture stdout/stderr in buffers so child process output NEVER pollutes MCP stdio JSON-RPC!
    const { stdout, stderr } = await execAsync(this.parseCmd, {
      cwd: this.cmdCwd,
      maxBuffer: 10 * 1024 * 1024,
      env: {
        ...process.env,
        AUTOSAR_SCHEMA_FILE: this.schemaPath,
        AUTOSAR_INSTANCES_FILE: this.instancesPath,
        AUTOSAR_OUTPUT_FILE: this.outputPath,
      },
    });
    const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
    return {
      command: this.parseCmd,
      durationMs: Date.now() - t0,
      output: combined.slice(0, 4000),
    };
  }

  async save(payload: {
    updatedInstances: EcucInstances;
    ops: SemanticOp[];
    baseRevision: string;
  }): Promise<SaveResult> {
    if (this.readOnly) {
      throw new Error("Backend is mounted in read-only mode; commit is disabled.");
    }

    // Optimistic concurrency check when writing back to the same file
    if (this.outputPath === this.instancesPath) {
      const currentRaw = await fs.readFile(this.instancesPath, "utf8");
      const currentRev = sha1(currentRaw).slice(0, 12);
      if (currentRev !== payload.baseRevision) {
        throw new Error(
          `Revision conflict: workspace file changed on disk (expected ${payload.baseRevision}, found ${currentRev}). Reload before committing.`
        );
      }
    }

    const serialized = JSON.stringify(payload.updatedInstances, null, 1) + "\n";
    const tmpPath = `${this.outputPath}.tmp.${process.pid}`;
    await fs.mkdir(path.dirname(this.outputPath), { recursive: true });
    await fs.writeFile(tmpPath, serialized, "utf8");
    await fs.rename(tmpPath, this.outputPath);

    const affectedFiles = [this.outputPath];
    let opsFile: string | undefined;
    let writebackOutput: string | undefined;
    let reparsed = false;

    if (this.writebackCmd) {
      opsFile = `${this.outputPath}.ops.json`;
      await fs.writeFile(
        opsFile,
        JSON.stringify(
          {
            projectName: this.projectName,
            baseRevision: payload.baseRevision,
            timestamp: new Date().toISOString(),
            ops: payload.ops,
          },
          null,
          2
        ) + "\n",
        "utf8"
      );
      affectedFiles.push(opsFile);

      const { stdout, stderr } = await execAsync(this.writebackCmd, {
        cwd: this.cmdCwd,
        maxBuffer: 10 * 1024 * 1024,
        env: {
          ...process.env,
          AUTOSAR_SCHEMA_FILE: this.schemaPath,
          AUTOSAR_INSTANCES_FILE: this.outputPath,
          AUTOSAR_OPS_FILE: opsFile,
        },
      });
      writebackOutput = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n").slice(0, 4000);
    }

    if (this.reparseAfterSave && this.parseCmd) {
      await this.reparse();
      reparsed = true;
    }

    const finalRaw = await fs.readFile(this.instancesPath, "utf8").catch(() => serialized);
    const newRevision = sha1(finalRaw).slice(0, 12);
    return {
      newRevision,
      affectedFiles,
      opsFile,
      writebackOutput,
      reparsed,
      message: `Committed ${payload.ops.length} operation(s) to ${this.outputPath} (rev ${newRevision})${reparsed ? " and reparsed workspace" : ""}.`,
    };
  }
}
