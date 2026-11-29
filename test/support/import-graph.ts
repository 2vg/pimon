// Import-graph helpers for the architecture boundary tests (TypeScript AST, not regexes).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

export const ROOT = path.resolve(import.meta.dirname, "../..");
const SOURCE = /\.(?:ts|mts|js|mjs|tsx|jsx)$/;
export const TEST = /\.(?:test|spec)\.(?:ts|mts|js|mjs|tsx|jsx)$/;

export function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(full);
    return SOURCE.test(entry.name) ? [full] : [];
  });
}

export const rel = (abs: string) => path.relative(ROOT, abs).split(path.sep).join("/");
export const inside = (target: string, dir: string) => target === dir || target.startsWith(`${dir}/`);
export const noExt = (target: string) => target.replace(/\.(?:m|c)?[jt]s$/, "");
// Relative specifiers resolve to a repo-relative path; bare ones (packages) stay as written.
export const targetOf = (file: string, spec: string) => (spec.startsWith(".") ? rel(path.resolve(path.dirname(file), spec)) : spec);

// Every form that loads a module: import/export-from (incl. type-only), import(), require(),
// import x = require(), and `typeof import("...")`.
export function specifiersIn(fileName: string, text: string): string[] {
  const out: string[] = [];
  const literal = (node: ts.Node | undefined) => (node && ts.isStringLiteralLike(node) ? node.text : undefined);
  const visit = (node: ts.Node): void => {
    let spec: string | undefined;
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      spec = literal(node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      spec = literal(node.moduleReference.expression);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      spec = literal(node.arguments[0]);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      spec = literal(node.argument.literal);
    }
    if (spec !== undefined) out.push(spec);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true));
  return out;
}

// Runtime (non-type-only) specifiers: what Node or esbuild actually loads.
export function runtimeSpecifiersIn(fileName: string, text: string): string[] {
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      if (!node.importClause?.isTypeOnly) out.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      if (!node.isTypeOnly) out.push(node.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteralLike(node.moduleReference.expression)) {
      if (!node.isTypeOnly) out.push(node.moduleReference.expression.text);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require")) &&
      node.arguments[0] &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      out.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true));
  return out;
}

export function violations(files: string[], check: (file: string, text: string) => string[]): string[] {
  return files.flatMap((file) => check(file, readFileSync(file, "utf8")).map((spec) => `${rel(file)} -> ${spec}`));
}
