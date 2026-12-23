import fs from "node:fs";

/**
 * One JSON object on disk. `update` replaces a single key and leaves every
 * other key, so cn and the IDE can share globalContext.json. `salvage` runs
 * only when the file does not parse; it may recover keys before the file is
 * rewritten.
 */
export class JsonFile<T extends object = Record<string, unknown>> {
  constructor(
    private readonly filePath: () => string,
    private readonly salvage?: (data: string) => Record<string, unknown>,
  ) {}

  update<K extends keyof T & string>(key: K, value: T[K]): void {
    const filepath = this.filePath();
    if (fs.existsSync(filepath)) {
      const data = fs.readFileSync(filepath, "utf-8");
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(data);
      } catch (e) {
        console.warn(
          `Error updating global context, attempting to salvage security-sensitive values: ${e}`,
        );
        const salvaged = this.salvage?.(data) ?? {};
        try {
          fs.unlinkSync(filepath);
        } catch (deleteError) {
          console.warn(
            `Error deleting corrupted global context file: ${deleteError}`,
          );
        }
        const newData = { ...salvaged, [key]: value };
        fs.writeFileSync(filepath, JSON.stringify(newData, null, 2));
        return;
      }
      parsed[key] = value;
      fs.writeFileSync(filepath, JSON.stringify(parsed, null, 2));
    } else {
      fs.writeFileSync(filepath, JSON.stringify({ [key]: value }, null, 2));
    }
  }

  get<K extends keyof T & string>(key: K): T[K] | undefined {
    const filepath = this.filePath();
    if (!fs.existsSync(filepath)) {
      return undefined;
    }
    const data = fs.readFileSync(filepath, "utf-8");
    try {
      const parsed: Partial<T> = JSON.parse(data);
      return parsed[key];
    } catch (e) {
      console.warn(
        `Error parsing global context, deleting corrupted file: ${e}`,
      );
      try {
        fs.unlinkSync(filepath);
      } catch (deleteError) {
        console.warn(
          `Error deleting corrupted global context file: ${deleteError}`,
        );
      }
      return undefined;
    }
  }
}
