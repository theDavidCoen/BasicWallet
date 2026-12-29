function makeDb() {
  return {
    execSync() {},
    runSync() {
      return { changes: 0, lastInsertRowId: 0 };
    },
    getFirstSync(sql: string) {
      const text = String(sql ?? "");
      if (/cipher_version/i.test(text)) return { cipher_version: "4.5.0" };
      if (/count\(/i.test(text)) return { c: 0 };
      return null;
    },
    getAllSync() {
      return [];
    },
    closeSync() {},
  };
}

export function openDatabaseSync() {
  return makeDb();
}
export function deleteDatabaseSync() {}
export default { openDatabaseSync, deleteDatabaseSync };
