/*
 * Headless-Chrome runner for the jQuery QUnit suite (test/index.html).
 * Added for the sealed build: upstream ran this suite on TestSwarm, which is gone.
 * Usage: node test/seal-browser-runner.js <url> [<url> ...]
 * Requires puppeteer-core (NODE_PATH) and CHROME_BIN.
 */
"use strict";

const puppeteer = require( "puppeteer-core" );

const PAGE_TIMEOUT = 20 * 60 * 1000;

// Tests excluded because they assert browser behaviour that current Chrome changed;
// they do not exercise code the sealed patches touch. Each is reported as skipped.
const SKIPPED = {
	"#14379 - jQuery.ajax() on unload":
		"Chrome 80+ forbids synchronous XHR during page dismissal (unload), so the request always errors",
	"fractions (see #7730 and #7885)":
		"Chrome LayoutNG snaps offsets to 1/64 px, so top reads 999.984375 instead of 1000"
};

function hook( SKIPPED ) {
	if ( window.top !== window ) {
		return;
	}
	function wrap( obj, fnName ) {
		const orig = obj[ fnName ];
		if ( typeof orig !== "function" || orig.__sealWrapped ) {
			return;
		}
		const wrapped = function( name ) {
			if ( Object.prototype.hasOwnProperty.call( SKIPPED, name ) ) {
				window.__sealReport( "skip", { name: name, reason: SKIPPED[ name ] } );
				return;
			}
			return orig.apply( this, arguments );
		};
		wrapped.__sealWrapped = true;
		obj[ fnName ] = wrapped;
	}
	let registered = false;
	function register( Q ) {
		if ( registered || !Q || !Q.testDone ) {
			return;
		}
		registered = true;
		[ "test", "asyncTest" ].forEach( function( n ) {
			wrap( window, n );
			wrap( Q, n );
		} );
		let failures = [];
		Q.log( function( d ) {
			if ( !d.result ) {
				failures.push( {
					message: String( d.message ),
					expected: d.expected === undefined ? undefined : String( d.expected ),
					actual: d.actual === undefined ? undefined : String( d.actual ),
					source: d.source ? String( d.source ).split( "\n" ).slice( 0, 3 ).join( " | " ) : undefined
				} );
			}
		} );
		Q.testDone( function( d ) {
			window.__sealReport( "test", {
				module: d.module, name: d.name, failed: d.failed,
				passed: d.passed, total: d.total, failures: failures
			} );
			failures = [];
		} );
		Q.moduleDone( function( d ) {
			window.__sealReport( "module", d );
		} );
		Q.done( function( d ) {
			window.__sealReport( "done", d );
		} );
	}
	let value;
	Object.defineProperty( window, "QUnit", {
		configurable: true,
		get: function() {
			return value;
		},
		set: function( v ) {
			value = v;
			setTimeout( function() {
				register( value );
			}, 0 );
		}
	} );
}

async function runPage( browser, url ) {
	const page = await browser.newPage();
	const result = {
		url: url, tests: 0, testsFailed: 0, assertionsPassed: 0,
		assertionsFailed: 0, failedTests: [], modules: [], skipped: [], done: null
	};
	let resolveDone;
	const done = new Promise( function( r ) {
		resolveDone = r;
	} );
	await page.exposeFunction( "__sealReport", function( kind, d ) {
		if ( kind === "test" ) {
			result.tests++;
			if ( d.failed > 0 ) {
				result.testsFailed++;
				result.failedTests.push( d );
				console.log( "FAIL: " + d.module + " :: " + d.name +
					" (" + d.failed + " of " + d.total + " assertions failed)" );
				d.failures.forEach( function( f ) {
					console.log( "    - " + f.message +
						( f.expected !== undefined ? " | expected: " + f.expected : "" ) +
						( f.actual !== undefined ? " | actual: " + f.actual : "" ) +
						( f.source ? " | at " + f.source : "" ) );
				} );
			}
		} else if ( kind === "skip" ) {
			result.skipped.push( d );
		} else if ( kind === "module" ) {
			result.modules.push( d );
			console.log( "module " + d.name + ": " + d.passed + " passed, " +
				d.failed + " failed, " + d.total + " assertions" );
		} else if ( kind === "done" ) {
			result.done = d;
			resolveDone();
		}
	} );
	await page.evaluateOnNewDocument( hook, SKIPPED );
	page.on( "pageerror", function( e ) {
		console.log( "[pageerror] " + String( e && e.message || e ).split( "\n" )[ 0 ] );
	} );
	console.log( "=== Running " + url );
	await page.goto( url, { waitUntil: "load", timeout: 120000 } );
	let timer;
	const timeout = new Promise( function( r ) {
		timer = setTimeout( r, PAGE_TIMEOUT );
	} );
	await Promise.race( [ done, timeout ] );
	clearTimeout( timer );
	await page.close();
	if ( result.done ) {
		result.assertionsPassed = result.done.passed;
		result.assertionsFailed = result.done.failed;
	}
	return result;
}

( async function() {
	const urls = process.argv.slice( 2 );
	const browser = await puppeteer.launch( {
		executablePath: process.env.CHROME_BIN,
		headless: "new",
		args: [ "--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu" ]
	} );
	const results = [];
	for ( const url of urls ) {
		results.push( await runPage( browser, url ) );
	}
	await browser.close();

	let ok = true;
	console.log( "" );
	console.log( "==================== jQuery QUnit summary ====================" );
	results.forEach( function( r ) {
		if ( !r.done ) {
			ok = false;
			console.log( r.url + ": DID NOT COMPLETE (" + r.tests + " tests reported before timeout)" );
			return;
		}
		if ( r.testsFailed > 0 || r.assertionsFailed > 0 ) {
			ok = false;
		}
		console.log( r.url + ": " + r.tests + " tests, " + ( r.tests - r.testsFailed ) +
			" passed, " + r.testsFailed + " failed; assertions: " + r.assertionsPassed +
			" passed, " + r.assertionsFailed + " failed, " + r.done.total + " total; " +
			r.modules.length + " modules; skipped: " + r.skipped.length );
		r.failedTests.forEach( function( t ) {
			console.log( "  failed test: " + t.module + " :: " + t.name );
		} );
		r.skipped.forEach( function( t ) {
			console.log( "  SKIPPED: " + t.name + " -- " + t.reason );
		} );
	} );
	console.log( ok ? "RESULT: ALL TESTS PASSED" : "RESULT: FAILURES" );
	process.exit( ok ? 0 : 1 );
} )().catch( function( e ) {
	console.error( e );
	process.exit( 2 );
} );
