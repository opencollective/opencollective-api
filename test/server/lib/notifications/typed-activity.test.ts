import fs from 'fs';
import path from 'path';

import { expect } from 'chai';
import ts from 'typescript';

/**
 * `TypedActivity` says which columns are never null for each activity type (`KnownColumns` in `typed-activity.ts`). This
 * test reads every `Activity.create`, `Activity.bulkCreate` and `Expense#createActivity` call with the compiler, and
 * checks that every creation site of a type sets the columns listed for it to a value that can't be null.
 */

const ROOT = path.resolve(__dirname, '../../../..');
const SCANNED_FOLDERS = ['server', 'cron', 'scripts'].map(folder => path.join(ROOT, folder) + path.sep);
const COLUMNS = [
  'data',
  'CollectiveId',
  'FromCollectiveId',
  'HostCollectiveId',
  'UserId',
  'UserTokenId',
  'TransactionId',
  'ExpenseId',
  'OrderId',
];

/** The comment activities are created by one helper, with a type that depends on the commented entity */
const COMMENT_ACTIVITY_TYPES = [
  'COLLECTIVE_COMMENT_CREATED',
  'CONVERSATION_COMMENT_CREATED',
  'EXPENSE_COMMENT_CREATED',
  'HOST_APPLICATION_COMMENT_CREATED',
  'ORDER_COMMENT_CREATED',
  'UPDATE_COMMENT_CREATED',
];

type ColumnStatus = 'nonNull' | 'nullable' | 'absent' | 'unknown';
type CreationSite = { location: string; types: string[]; columns: Record<string, ColumnStatus> | null };

/** The `KnownColumns` of `typed-activity.ts`: activity type => columns that are never null */
const getKnownColumns = (): Record<string, string[]> => {
  const source = fs.readFileSync(path.join(ROOT, 'server/lib/notifications/typed-activity.ts'), 'utf8');
  const block = source.match(/type KnownColumns = \{([\s\S]*?)\n\};/)?.[1] || '';
  const entries = [...block.matchAll(/\[ActivityTypes\.([A-Z0-9_]+)\]:\s*([^;]+);/g)];
  return Object.fromEntries(
    entries.map(([, type, columns]) => [type, [...columns.matchAll(/'(\w+)'/g)].map(m => m[1])]),
  );
};

const createProgram = () => {
  const configPath = path.join(ROOT, 'tsconfig.json');
  const { config } = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, ROOT);
  // `incremental` would write the build info of the real configuration
  const options = { ...parsed.options, strict: true, noEmit: true, incremental: false, tsBuildInfoFile: undefined };
  return ts.createProgram(parsed.fileNames, options);
};

const findCreationSites = (program: ts.Program) => {
  const checker = program.getTypeChecker();
  const sites: CreationSite[] = [];
  const wideSites: Record<string, Record<string, ColumnStatus>> = {};

  const canBeNull = (type: ts.Type) =>
    (type.isUnion() ? type.types : [type]).some(
      part =>
        part.flags &
        (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void | ts.TypeFlags.Any | ts.TypeFlags.Unknown),
    );

  /** The enum members of a type, or null when it is not made of enum members only */
  const getEnumMembers = (type: ts.Type | undefined): string[] | null => {
    const parts = type ? (type.isUnion() ? type.types : [type]) : [];
    const names = parts.map(part => (part.flags & ts.TypeFlags.EnumLiteral && part.symbol ? part.symbol.name : null));
    return names.length && names.every(Boolean) && names.length <= 10 ? (names as string[]) : null;
  };

  /** The object literals given to `create`: the argument itself, its elements, or the literal a variable was set to */
  const getLiterals = (argument: ts.Expression): ts.ObjectLiteralExpression[] => {
    if (ts.isObjectLiteralExpression(argument)) {
      return [argument];
    } else if (ts.isArrayLiteralExpression(argument)) {
      return argument.elements.filter(ts.isObjectLiteralExpression);
    } else if (ts.isIdentifier(argument)) {
      const declaration = checker.getSymbolAtLocation(argument)?.valueDeclaration;
      if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer) {
        return getLiterals(declaration.initializer);
      }
    }
    return [];
  };

  const readLiteral = (literal: ts.ObjectLiteralExpression, sourceFile: ts.SourceFile) => {
    const properties = new Map<string, ts.ObjectLiteralElementLike>();
    let hasSpread = false;
    for (const property of literal.properties) {
      if (ts.isSpreadAssignment(property)) {
        hasSpread = true;
      } else if (property.name) {
        properties.set(property.name.getText(sourceFile), property);
      }
    }

    const getInitializer = (name: string) => {
      const property = properties.get(name);
      return property && ts.isShorthandPropertyAssignment(property)
        ? property.name
        : property && ts.isPropertyAssignment(property)
          ? property.initializer
          : undefined;
    };

    const columns: Record<string, ColumnStatus> = {};
    for (const column of COLUMNS) {
      const node = getInitializer(column);
      columns[column] = !properties.has(column)
        ? hasSpread
          ? 'unknown'
          : 'absent'
        : !node
          ? 'unknown'
          : canBeNull(checker.getTypeAtLocation(node))
            ? 'nullable'
            : 'nonNull';
    }
    const typeNode = getInitializer('type');
    return { columns, types: typeNode ? getEnumMembers(checker.getTypeAtLocation(typeNode)) : null };
  };

  for (const sourceFile of program.getSourceFiles()) {
    if (!SCANNED_FOLDERS.some(folder => sourceFile.fileName.startsWith(folder)) || sourceFile.isDeclarationFile) {
      continue;
    }

    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text;
        const target = node.expression.expression.getText(sourceFile);
        const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart());
        const location = `${path.relative(ROOT, sourceFile.fileName)}:${line + 1}`;
        const argument = node.arguments[0];

        if ((method === 'create' || method === 'bulkCreate') && /(^|\.)Activity$/.test(target) && argument) {
          const literals = getLiterals(argument);
          if (literals.length) {
            for (const literal of literals) {
              const { columns, types } = readLiteral(literal, sourceFile);
              if (types) {
                sites.push({ location, types, columns });
              } else {
                wideSites[location] = columns; // The type depends on the caller: see the helpers below
              }
            }
          } else {
            // A computed value: what matters is the type of its properties
            const argumentType = checker.getTypeAtLocation(argument);
            const itemType = checker.isArrayType(argumentType)
              ? checker.getTypeArguments(argumentType as ts.TypeReference)[0]
              : argumentType;
            const typeSymbol = checker.getPropertyOfType(itemType, 'type');
            const types = getEnumMembers(typeSymbol && checker.getTypeOfSymbolAtLocation(typeSymbol, argument));
            const columns = Object.fromEntries(
              COLUMNS.map(column => {
                const symbol = checker.getPropertyOfType(itemType, column);
                const status = !symbol
                  ? 'absent'
                  : canBeNull(checker.getTypeOfSymbolAtLocation(symbol, argument))
                    ? 'nullable'
                    : 'nonNull';
                return [column, status as ColumnStatus];
              }),
            );
            sites.push({ location, types: types || [`UNRESOLVED ${location}`], columns });
          }
        } else if (
          method === 'createActivity' &&
          argument &&
          checker.getTypeAtLocation(node.expression.expression).symbol?.name === 'Expense'
        ) {
          const types = getEnumMembers(checker.getTypeAtLocation(argument));
          sites.push({ location, types: types || [`UNRESOLVED ${location}`], columns: null });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }

  // `Expense#createActivity` and the comment helper create their activities from a type given by their callers
  const getWideSite = (file: string) => Object.entries(wideSites).find(([location]) => location.startsWith(file))?.[1];
  const expenseColumns = getWideSite('server/models/Expense.ts') || null;
  for (const site of sites) {
    site.columns = site.columns || expenseColumns;
  }
  sites.push({
    location: 'server/graphql/common/comment.ts',
    types: COMMENT_ACTIVITY_TYPES,
    columns: getWideSite('server/graphql/common/comment.ts') || null,
  });

  return { sites, wideSiteLocations: Object.keys(wideSites) };
};

describe('server/lib/notifications/typed-activity', () => {
  it('lists only columns that all the creation sites of a type set to a value that is never null', function () {
    this.timeout(180_000);

    const knownColumns = getKnownColumns();
    expect(Object.keys(knownColumns).length).to.be.greaterThan(100);

    const { sites, wideSiteLocations } = findCreationSites(createProgram());
    const sitesByType = new Map<string, CreationSite[]>();
    for (const site of sites) {
      for (const type of site.types) {
        sitesByType.set(type, [...(sitesByType.get(type) || []), site]);
      }
    }

    const problems: string[] = [];
    for (const [type, columns] of Object.entries(knownColumns)) {
      const typeSites = sitesByType.get(type);
      if (!typeSites) {
        problems.push(`${type}: no creation site`);
        continue;
      }

      for (const column of columns) {
        for (const site of typeSites) {
          if (site.columns?.[column] !== 'nonNull') {
            problems.push(`${type}.${column}: ${site.columns?.[column] || 'unknown'} in ${site.location}`);
          }
        }
      }
    }
    expect(problems, 'columns that a creation site can leave null').to.deep.eq([]);

    // Creation sites whose type could not be read would hide a type from this test
    const unresolved = sites.flatMap(site => site.types.filter(type => type.startsWith('UNRESOLVED')));
    expect(unresolved).to.deep.eq([]);

    // The only creation sites that don't set a type are the two helpers above
    expect(wideSiteLocations.map(location => location.split(':')[0]).sort()).to.deep.eq([
      'server/graphql/common/comment.ts',
      'server/models/Expense.ts',
    ]);
  });
});
