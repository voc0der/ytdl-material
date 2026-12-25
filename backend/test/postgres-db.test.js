const postgres_store = require('../postgres-store');
const { assert, db_api, config_api } = require('./test-shared');
const { createFakeMongo } = require('./helpers/fake-mongo');

describe('PostgreSQL backend integration points', function() {
    let originalConfigFile = null;
    let originalPostgresStoreFns = null;

    beforeEach(function() {
        originalConfigFile = JSON.parse(JSON.stringify(config_api.getConfigFile()));
        originalPostgresStoreFns = { ...postgres_store };
    });

    afterEach(async function() {
        Object.assign(postgres_store, originalPostgresStoreFns);
        config_api.setConfigFile(originalConfigFile);
        db_api.resetMongoClientCtor();
        db_api.setLocalDBMode(!!config_api.getConfigItem('ytdl_use_local_db'));
    });

    function configurePostgresRemote() {
        config_api.setConfigItem('ytdl_use_local_db', false);
        config_api.setConfigItem('ytdl_remote_db_type', 'postgres');
        config_api.setConfigItem('ytdl_postgresdb_connection_string', 'postgresql://user:pass@db.example:5432/ytdl-material');
    }

    it('leaves PostgreSQL SSL connection settings in the connection string for pg', function() {
        const config = db_api.parsePostgresConnectionConfig('postgresql://user:pass@db.example:5432/ytdl-material?sslmode=verify-ca&sslrootcert=/certs/ca.crt');

        assert.deepStrictEqual(Object.keys(config), ['connectionString']);
        const { searchParams } = new URL(config.connectionString);
        assert.strictEqual(searchParams.get('sslmode'), 'verify-ca');
        assert.strictEqual(searchParams.get('sslrootcert'), '/certs/ca.crt');
    });

    it('wraps PostgreSQL index expressions when ensuring schema', async function() {
        const queries = [];
        const fakePool = {
            query: async (queryText) => {
                queries.push(queryText);
                return { rows: [] };
            }
        };

        await postgres_store.ensureSchema(fakePool, {
            files: {
                primary_key: 'uid',
                field_types: {
                    uid: 'text',
                    registered: 'numeric',
                    isAudio: 'boolean',
                    duplicate_key: 'text'
                },
                indexes: [
                    { keys: { registered: -1 } },
                    { keys: { duplicate_key: 1, registered: 1 } },
                    { keys: { isAudio: 1, registered: -1 } }
                ]
            }
        });

        const indexQueries = queries.filter(queryText => queryText.includes('CREATE INDEX IF NOT EXISTS'));
        assert(indexQueries.length >= 3);
        assert(indexQueries.some(queryText => queryText.includes('(CASE WHEN') && queryText.includes('END) DESC NULLS LAST')));
        assert(indexQueries.some(queryText => queryText.includes("ELSE md5(doc #>> '{duplicate_key}') END") && queryText.includes('ASC NULLS LAST')));
        assert(indexQueries.some(queryText => queryText.includes('(CASE WHEN') && queryText.includes('END) ASC NULLS LAST')));
    });

    it('does not emit unused parameters for simple equality filters', async function() {
        let capturedQuery = null;
        let capturedParams = null;
        const fakePool = {
            query: async (queryText, params) => {
                capturedQuery = queryText;
                capturedParams = params;
                return { rows: [] };
            }
        };

        await postgres_store.getRecords(fakePool, {
            download_queue: {
                field_types: {
                    finished: 'boolean'
                }
            }
        }, 'download_queue', { finished: false });

        assert.strictEqual(capturedQuery, 'SELECT doc FROM "download_queue" WHERE jsonb_extract_path(doc, VARIADIC $1::text[]) = $2::jsonb');
        assert.deepStrictEqual(capturedParams, [['finished'], 'false']);
    });

    it('projects selected PostgreSQL JSON fields before returning records', async function() {
        let capturedQuery = null;
        let capturedParams = null;
        const fakePool = {
            query: async (queryText, params) => {
                capturedQuery = queryText;
                capturedParams = params;
                return {
                    rows: [{
                        doc: {
                            uid: 'download-1',
                            options: {playlistBatchId: 'batch-1'}
                        }
                    }]
                };
            }
        };

        const records = await postgres_store.getRecords(
            fakePool,
            {
                download_queue: {
                    primary_key: 'uid',
                    field_types: {
                        uid: 'text',
                        timestamp_start: 'numeric'
                    }
                }
            },
            'download_queue',
            null,
            false,
            {by: 'timestamp_start', order: -1},
            [0, 20],
            ['uid', 'options.playlistBatchId']
        );

        assert(capturedQuery.startsWith("SELECT jsonb_strip_nulls(jsonb_build_object('uid', doc #> '{uid}', 'options', jsonb_strip_nulls(jsonb_build_object('playlistBatchId', doc #> '{options,playlistBatchId}')))) AS doc"));
        assert(capturedQuery.includes('ORDER BY CASE WHEN'));
        assert(capturedQuery.includes('DESC NULLS LAST'));
        assert(capturedQuery.endsWith(' OFFSET $2 LIMIT $3'));
        assert(!capturedQuery.includes('prefetched_info'));
        assert(!capturedQuery.includes("'error'"));
        assert.deepStrictEqual(capturedParams, [['timestamp_start'], 0, 20]);
        assert.deepStrictEqual(records, [{
            uid: 'download-1',
            options: {playlistBatchId: 'batch-1'}
        }]);
    });

    it('serializes undefined update values as JSON null for PostgreSQL updates', async function() {
        let capturedQuery = null;
        let capturedParams = null;
        const fakePool = {
            query: async (queryText, params) => {
                capturedQuery = queryText;
                capturedParams = params;
                return { rowCount: 1 };
            }
        };

        await postgres_store.updateRecord(fakePool, {
            tasks: {
                primary_key: 'key',
                field_types: {
                    key: 'text'
                }
            }
        }, 'tasks', {key: 'missing_files_check'}, {data: undefined, running: false});

        assert(capturedQuery.includes('jsonb_set'));
        assert(!capturedParams.includes(undefined));
        assert(capturedParams.includes('null'));
    });

    it('uses hashed text predicates for string equality filters', async function() {
        let capturedQuery = null;
        let capturedParams = null;
        const fakePool = {
            query: async (queryText, params) => {
                capturedQuery = queryText;
                capturedParams = params;
                return { rows: [] };
            }
        };

        await postgres_store.getRecords(fakePool, {
            files: {
                field_types: {
                    url: 'text'
                }
            }
        }, 'files', { url: 'https://example.com/watch?v=abc123' });

        assert.strictEqual(capturedQuery, 'SELECT doc FROM "files" WHERE CASE WHEN jsonb_extract_path_text(doc, VARIADIC $1::text[]) IS NULL THEN NULL ELSE md5(jsonb_extract_path_text(doc, VARIADIC $1::text[])) END = md5($2::text) AND jsonb_extract_path(doc, VARIADIC $1::text[]) = to_jsonb($2::text)');
        assert.deepStrictEqual(capturedParams, [['url'], 'https://example.com/watch?v=abc123']);
    });

    it('uses hashed text predicates for string IN filters', async function() {
        let capturedQuery = null;
        let capturedParams = null;
        const fakePool = {
            query: async (queryText, params) => {
                capturedQuery = queryText;
                capturedParams = params;
                return { rows: [] };
            }
        };

        await postgres_store.getRecords(fakePool, {
            files: {
                field_types: {
                    'category.uid': 'text'
                }
            }
        }, 'files', { 'category.uid': { $in: ['cat-a', 'cat-b'] } });

        assert.strictEqual(capturedQuery, 'SELECT doc FROM "files" WHERE CASE WHEN jsonb_extract_path_text(doc, VARIADIC $2::text[]) IS NULL THEN NULL ELSE md5(jsonb_extract_path_text(doc, VARIADIC $2::text[])) END = ANY(ARRAY(SELECT md5(value) FROM unnest($1::text[]) AS value)) AND jsonb_extract_path_text(doc, VARIADIC $2::text[]) = ANY($1::text[])');
        assert.deepStrictEqual(capturedParams, [['cat-a', 'cat-b'], ['category', 'uid']]);
    });

    it('connectToDB selects PostgreSQL when configured', async function() {
        configurePostgresRemote();

        const fakePool = { query: async () => ({ rows: [] }) };
        let capturedConnectionString = null;
        postgres_store.createConnection = async (connectionString) => {
            capturedConnectionString = connectionString;
            return fakePool;
        };
        postgres_store.closeConnection = async () => {};

        const success = await db_api.connectToDB(0, true);

        assert.strictEqual(success, true);
        assert.strictEqual(capturedConnectionString, 'postgresql://user:pass@db.example:5432/ytdl-material');
        assert.strictEqual(db_api.getActiveDBType(), 'postgres');
        assert.strictEqual(db_api.isUsingPostgresDB(), true);
    });

    it('tries out another PostgreSQL database without switching to it', async function() {
        configurePostgresRemote();
        const pool_in_use = { id: 'in use' };
        const pool_tried = { id: 'tried' };
        const opened = [];
        const closed = [];
        postgres_store.createConnection = async (connection_string, tables, options) => {
            opened.push([connection_string, options.testOnly]);
            return options.testOnly ? pool_tried : pool_in_use;
        };
        postgres_store.closeConnection = async pool => { closed.push(pool); };
        assert.strictEqual(await db_api.connectToDB(0, true), true);
        closed.length = 0;

        assert.strictEqual(await db_api.connectToDB(0, true, 'postgresql://elsewhere.test:5432/other'), true);

        assert.deepStrictEqual(opened, [
            ['postgresql://user:pass@db.example:5432/ytdl-material', false],
            ['postgresql://elsewhere.test:5432/other', true]
        ]);
        assert.deepStrictEqual(closed, [pool_tried]);
        assert.strictEqual(db_api.isUsingPostgresDB(), true);
    });

    it('delegates CRUD and stats calls to the PostgreSQL store', async function() {
        configurePostgresRemote();

        const fakePool = { query: async () => ({ rows: [] }) };
        const calls = [];

        postgres_store.createConnection = async () => fakePool;
        postgres_store.closeConnection = async () => {};
        postgres_store.insertRecord = async (...args) => {
            calls.push({ name: 'insertRecord', args });
            return true;
        };
        postgres_store.getRecord = async (...args) => {
            calls.push({ name: 'getRecord', args });
            return { uid: 'pg-1' };
        };
        postgres_store.getRecords = async (...args) => {
            calls.push({ name: 'getRecords', args });
            return [{ uid: 'pg-1' }];
        };
        postgres_store.updateRecord = async (...args) => {
            calls.push({ name: 'updateRecord', args });
            return true;
        };
        postgres_store.removeRecord = async (...args) => {
            calls.push({ name: 'removeRecord', args });
            return true;
        };
        postgres_store.getTableStats = async (...args) => {
            calls.push({ name: 'getTableStats', args });
            return { records_count: 7 };
        };

        await db_api.connectToDB(0, true);
        await db_api.insertRecordIntoTable('test', { uid: 'pg-1' });
        const record = await db_api.getRecord('test', { uid: 'pg-1' });
        const records = await db_api.getRecords('test');
        const updated = await db_api.updateRecord('test', { uid: 'pg-1' }, { added_field: true });
        const removed = await db_api.removeRecord('test', { uid: 'pg-1' });
        const stats = await db_api.getDBStats();

        assert(record && record.uid === 'pg-1');
        assert(Array.isArray(records) && records.length === 1);
        assert.strictEqual(updated, true);
        assert.strictEqual(removed, true);
        assert.strictEqual(stats.current_db_label, 'PostgreSQL');
        assert.strictEqual(stats.configured_remote_db_label, 'PostgreSQL');
        assert.strictEqual(stats.stats_by_table.files.records_count, 7);
        assert(calls.some(call => call.name === 'insertRecord'));
        assert(calls.some(call => call.name === 'getRecord'));
        assert(calls.some(call => call.name === 'getRecords'));
        assert(calls.some(call => call.name === 'updateRecord'));
        assert(calls.some(call => call.name === 'removeRecord'));
        assert(calls.some(call => call.name === 'getTableStats'));
    });

    it('delegates batch, array and aggregate calls to the PostgreSQL store', async function() {
        configurePostgresRemote();

        const fakePool = { query: async () => ({ rows: [] }) };
        const calls = [];
        const record = name => async (...args) => {
            calls.push([name, ...args.slice(2)]);
            return name === 'findDuplicatesByKey' || name === 'aggregateRecords' ? [{ uid: 'pg-2' }] : true;
        };
        postgres_store.createConnection = async () => fakePool;
        postgres_store.closeConnection = async () => {};
        for (const name of ['insertRecords', 'bulkInsertRecords', 'aggregateRecords', 'updateRecords', 'removePropertyFromRecord',
            'bulkUpdateRecordsByKey', 'pushToRecordsArray', 'pullFromRecordsArray', 'findDuplicatesByKey', 'removeAllRecords']) {
            postgres_store[name] = record(name);
        }

        await db_api.connectToDB(0, true);
        assert.strictEqual(await db_api.insertRecordsIntoTable('test', [{ uid: 'pg-1' }], true), true);
        assert.strictEqual(await db_api.bulkInsertRecordsIntoTable('test', [{ uid: 'pg-2' }]), true);
        assert.deepStrictEqual(await db_api.aggregateRecords('test', [{ $match: { key: 'k' } }]), [{ uid: 'pg-2' }]);
        assert.strictEqual(await db_api.updateRecords('test', { key: 'k' }, { added_field: true }), true);
        assert.strictEqual(await db_api.removePropertyFromRecord('test', { uid: 'pg-1' }, { test_remove: true }), true);
        assert.strictEqual(await db_api.bulkUpdateRecordsByKey('test', 'uid', { 'pg-1': { added_field: false } }), true);
        assert.strictEqual(await db_api.pushToRecordsArray('test', { uid: 'pg-1' }, 'list', 'a'), true);
        assert.strictEqual(await db_api.pullFromRecordsArray('test', { uid: 'pg-1' }, 'list', 'a'), true);
        assert.deepStrictEqual(await db_api.findDuplicatesByKey('test', 'key'), [{ uid: 'pg-2' }]);
        assert.strictEqual(await db_api.removeAllRecords('test', { key: 'k' }), true);

        assert.deepStrictEqual(calls, [
            ['insertRecords', 'test', [{ uid: 'pg-1' }], true],
            ['bulkInsertRecords', 'test', [{ uid: 'pg-2' }]],
            ['aggregateRecords', 'test', [{ $match: { key: 'k' } }]],
            // Update filters reach the store as literal matches.
            ['updateRecords', 'test', { key: { $eq: 'k' } }, { added_field: true }],
            ['removePropertyFromRecord', 'test', { uid: 'pg-1' }, { test_remove: true }],
            ['bulkUpdateRecordsByKey', 'test', 'uid', { 'pg-1': { added_field: false } }],
            ['pushToRecordsArray', 'test', { uid: 'pg-1' }, 'list', 'a'],
            ['pullFromRecordsArray', 'test', { uid: 'pg-1' }, 'list', 'a'],
            ['findDuplicatesByKey', 'test', 'key'],
            ['removeAllRecords', 'test', { key: 'k' }]
        ]);
    });

    it('uses an inclusion projection for MongoDB reads', async function() {
        config_api.setConfigItem('ytdl_use_local_db', false);
        config_api.setConfigItem('ytdl_remote_db_type', 'mongo');
        config_api.setConfigItem('ytdl_mongodb_connection_string', 'mongodb://projection-db');

        const heavyweightValue = 'captured output'.repeat(1000);
        const { FakeMongoClient } = createFakeMongo({
            collections: {
                'mongodb://projection-db': {
                    download_queue: [{
                        uid: 'download-1',
                        error: heavyweightValue,
                        prefetched_info: [{description: heavyweightValue}],
                        options: {
                            playlistBatchId: 'batch-1',
                            additionalArgs: [heavyweightValue]
                        }
                    }]
                }
            }
        });
        db_api.setMongoClientCtor(FakeMongoClient);

        const connected = await db_api.connectToDB(0, true);
        const records = await db_api.getRecords(
            'download_queue',
            null,
            false,
            null,
            null,
            ['uid', 'options.playlistBatchId']
        );

        assert.strictEqual(connected, true);
        assert.deepStrictEqual(records, [{
            uid: 'download-1',
            options: {playlistBatchId: 'batch-1'}
        }]);
    });

    it('requires local DB mode to be disabled before DB-to-DB migration', async function() {
        config_api.setConfigItem('ytdl_use_local_db', true);
        config_api.setConfigItem('ytdl_db_migrate', 'postgres');

        await assert.rejects(
            async () => await db_api.runConfiguredDBMigration(),
            /ytdl_db_migrate requires ytdl_use_local_db to be false/
        );
    });

    it('requires both remote connection strings before DB-to-DB migration', async function() {
        config_api.setConfigItem('ytdl_use_local_db', false);
        config_api.setConfigItem('ytdl_db_migrate', 'postgres');
        config_api.setConfigItem('ytdl_mongodb_connection_string', '');
        config_api.setConfigItem('ytdl_postgresdb_connection_string', 'postgresql://user:pass@db.example:5432/ytdl-material');

        await assert.rejects(
            async () => await db_api.runConfiguredDBMigration(),
            /requires both ytdl_mongodb_connection_string and ytdl_postgresdb_connection_string/
        );
    });

    it('refuses DB-to-DB migration when the target PostgreSQL database already has records', async function() {
        config_api.setConfigItem('ytdl_use_local_db', false);
        config_api.setConfigItem('ytdl_db_migrate', 'postgres');
        config_api.setConfigItem('ytdl_mongodb_connection_string', 'mongodb://mongo.example:27017/ytdl_material');
        config_api.setConfigItem('ytdl_postgresdb_connection_string', 'postgresql://user:pass@db.example:5432/ytdl-material');

        const fakePool = { id: 'target' };
        let createConnectionCalls = 0;
        let readAllTablesCalled = false;
        let replaceAllTablesCalled = false;

        postgres_store.createConnection = async (connectionString, tables, options = {}) => {
            createConnectionCalls += 1;
            assert.strictEqual(connectionString, 'postgresql://user:pass@db.example:5432/ytdl-material');
            assert.deepStrictEqual(options, { testOnly: true });
            return fakePool;
        };
        postgres_store.closeConnection = async (pool) => {
            assert.strictEqual(pool, fakePool);
        };
        postgres_store.hasAnyRecords = async (pool) => {
            assert.strictEqual(pool, fakePool);
            return true;
        };
        postgres_store.readAllTables = async () => {
            readAllTablesCalled = true;
            return {};
        };
        postgres_store.replaceAllTables = async () => {
            replaceAllTablesCalled = true;
            return true;
        };

        await assert.rejects(
            async () => await db_api.runConfiguredDBMigration(),
            /target PostgreSQL database already contains data/
        );

        assert.strictEqual(createConnectionCalls, 1);
        assert.strictEqual(readAllTablesCalled, false);
        assert.strictEqual(replaceAllTablesCalled, false);
    });

    it('migrates records between remote stores through the shared migration helper', async function() {
        const sourcePool = { id: 'source' };
        const targetPool = { id: 'target' };
        const snapshot = {
            files: [{ uid: 'file-1' }],
            playlists: [],
            categories: [],
            subscriptions: [],
            downloads: [],
            users: [],
            roles: [],
            download_queue: [],
            tasks: [],
            notifications: [],
            archives: [],
            test: [{ uid: 'test-1' }]
        };
        const createCalls = [];
        const closeCalls = [];
        let replaceArgs = null;

        postgres_store.createConnection = async (connectionString) => {
            createCalls.push(connectionString);
            return connectionString.includes('source') ? sourcePool : targetPool;
        };
        postgres_store.closeConnection = async (pool) => {
            closeCalls.push(pool.id);
        };
        postgres_store.readAllTables = async (pool) => {
            assert.strictEqual(pool, sourcePool);
            return snapshot;
        };
        postgres_store.replaceAllTables = async (pool, tables, records) => {
            replaceArgs = { pool, tables, records };
            return true;
        };

        const success = await db_api._migrateRemoteDB(
            'postgres',
            'postgres',
            'postgresql://source-db',
            'postgresql://target-db'
        );

        assert.strictEqual(success, true);
        assert.deepStrictEqual(createCalls, ['postgresql://source-db', 'postgresql://target-db']);
        assert.deepStrictEqual(closeCalls, ['source', 'target']);
        assert.strictEqual(replaceArgs.pool, targetPool);
        assert.deepStrictEqual(replaceArgs.records, snapshot);
        assert(replaceArgs.tables.files);
    });

    it('persists the migration target and clears ytdl_db_migrate after a successful migration', async function() {
        config_api.setConfigItem('ytdl_use_local_db', false);
        config_api.setConfigItem('ytdl_remote_db_type', 'mongo');
        config_api.setConfigItem('ytdl_db_migrate', 'postgres');
        config_api.setConfigItem('ytdl_mongodb_connection_string', 'mongodb://source-db');
        config_api.setConfigItem('ytdl_postgresdb_connection_string', 'postgresql://target-db');

        const { FakeMongoClient } = createFakeMongo({
            collections: {
                'mongodb://source-db': {
                    files: [{ uid: 'mongo-file-1' }]
                }
            }
        });
        db_api.setMongoClientCtor(FakeMongoClient);

        const fakeTargetPool = { id: 'target' };
        let replacedRecords = null;
        postgres_store.createConnection = async () => fakeTargetPool;
        postgres_store.closeConnection = async () => {};
        postgres_store.hasAnyRecords = async () => false;
        postgres_store.replaceAllTables = async (pool, tables, records) => {
            assert.strictEqual(pool, fakeTargetPool);
            replacedRecords = records;
            return true;
        };

        const success = await db_api.runConfiguredDBMigration();

        assert.strictEqual(success, true);
        assert.deepStrictEqual(replacedRecords.files, [{ uid: 'mongo-file-1' }]);
        assert.strictEqual(config_api.getConfigItem('ytdl_remote_db_type'), 'postgres');
        assert.strictEqual(config_api.getConfigItem('ytdl_db_migrate'), '');
    });

    it('bootstraps an empty remote PostgreSQL database from local DB data', async function() {
        db_api.setLocalDBMode(true);
        await db_api.removeAllRecords('test');
        await db_api.insertRecordIntoTable('test', { uid: 'local-test-record', key: 'local-key' });

        config_api.setConfigItem('ytdl_use_local_db', false);
        config_api.setConfigItem('ytdl_remote_db_type', 'postgres');
        config_api.setConfigItem('ytdl_postgresdb_connection_string', 'postgresql://bootstrap-target');
        config_api.setConfigItem('ytdl_db_migrate', '');
        db_api.setLocalDBMode(false);

        const fakeTargetPool = { id: 'bootstrap-target' };
        let replaceArgs = null;
        postgres_store.createConnection = async () => fakeTargetPool;
        postgres_store.closeConnection = async () => {};
        postgres_store.hasAnyRecords = async () => false;
        postgres_store.replaceAllTables = async (pool, tables, records) => {
            replaceArgs = { pool, tables, records };
            return true;
        };

        const bootstrapped = await db_api.bootstrapRemoteDBFromLocalIfNeeded();

        assert.strictEqual(bootstrapped, true);
        assert.strictEqual(replaceArgs.pool, fakeTargetPool);
        assert.deepStrictEqual(replaceArgs.records.test, [{ uid: 'local-test-record', key: 'local-key' }]);
    });

    it('rolls back MongoDB destination changes when a staged swap fails', async function() {
        const sourcePool = { id: 'source' };
        const { FakeMongoClient, databases } = createFakeMongo({
            collections: {
                'mongodb://target-db': {
                    files: [{ uid: 'existing-file' }],
                    playlists: [{ id: 'existing-playlist' }]
                }
            },
            behavior: {
                renameFailure: (currentCollectionName, nextCollectionName) => currentCollectionName.startsWith('playlists__incoming_') && nextCollectionName === 'playlists'
            }
        });
        db_api.setMongoClientCtor(FakeMongoClient);

        postgres_store.createConnection = async () => sourcePool;
        postgres_store.closeConnection = async () => {};
        postgres_store.readAllTables = async () => ({
            files: [{ uid: 'new-file' }],
            playlists: [{ id: 'new-playlist' }],
            categories: [],
            subscriptions: [],
            downloads: [],
            users: [],
            roles: [],
            download_queue: [],
            tasks: [],
            notifications: [],
            archives: [],
            test: []
        });

        await assert.rejects(
            async () => await db_api._migrateRemoteDB('postgres', 'mongo', 'postgresql://source-db', 'mongodb://target-db'),
            /rename failed/
        );

        const targetDatabase = databases.get('mongodb://target-db');
        assert.deepStrictEqual(targetDatabase.snapshot('files'), [{ uid: 'existing-file' }]);
        assert.deepStrictEqual(targetDatabase.snapshot('playlists'), [{ id: 'existing-playlist' }]);
        assert.deepStrictEqual(targetDatabase.collectionNames(), ['files', 'playlists']);
    });

    it('executes duplicate count aggregate pipelines in SQL for PostgreSQL', async function() {
        const fakePool = {
            query: async (queryText, params) => {
                assert(queryText.includes('GROUP BY'));
                assert(queryText.includes('"duplicate_group_count"'));
                assert(queryText.includes('"count" >'));
                assert(params.length > 0);
                return { rows: [{ duplicate_group_count: 4 }] };
            }
        };

        const aggregateRows = await postgres_store.aggregateRecords(fakePool, {
            files: {
                primary_key: 'uid',
                field_types: {
                    uid: 'text',
                    duplicate_key: 'text'
                }
            }
        }, 'files', [
            { $match: { duplicate_key: { $ne: null } } },
            { $group: { _id: '$duplicate_key', count: { $sum: 1 } } },
            { $match: { count: { $gt: 1 } } },
            { $count: 'duplicate_group_count' }
        ]);

        assert.deepStrictEqual(aggregateRows, [{ duplicate_group_count: 4 }]);
    });

    it('executes duplicate group aggregate pipelines in SQL for PostgreSQL', async function() {
        const fakePool = {
            query: async (queryText) => {
                assert(queryText.includes('MAX('));
                assert(queryText.includes('ORDER BY "newest_registered" DESC'));
                return { rows: [{ _id: 'dup-1', count: 2, newest_registered: '123' }] };
            }
        };

        const aggregateRows = await postgres_store.aggregateRecords(fakePool, {
            files: {
                primary_key: 'uid',
                field_types: {
                    uid: 'text',
                    duplicate_key: 'text',
                    registered: 'numeric'
                }
            }
        }, 'files', [
            { $match: { duplicate_key: { $ne: null } } },
            { $group: { _id: '$duplicate_key', count: { $sum: 1 }, newest_registered: { $max: '$registered' } } },
            { $match: { count: { $gt: 1 } } },
            { $sort: { newest_registered: -1 } }
        ]);

        assert.deepStrictEqual(aggregateRows, [{ _id: 'dup-1', count: 2, newest_registered: '123' }]);
    });
});
