// Rings & I dashboard: data loader and live refresh.
// 1. Loads the history baked into the artifact (data/history.json, to 29 Nov 2026).
// 2. Adds the days saved by earlier refreshes (shared "days/<date>" documents).
// 3. Fetches fresh days from Meta Ads, Zoho CRM and Shopify with the viewer's
//    own connectors, saves them for everyone, then starts the dashboard (app.js).
(function () {
  'use strict';

  // ---------------------------------------------------------------- settings
  var HIST_END = '2026-11-29';          // last day in data/history.json
  var PUNE_SPLIT_START = '2026-11-21';  // Bund Garden's first trading day
  var REFETCH_DAYS = 7;                 // Meta keeps revising recent days
  var ZOHO_REFETCH_DAYS = 15;           // stores log visits in Zoho days late
  var MAX_WINDOW_DAYS = 45;             // cap on one fetch
  var FRESH_MS = 3 * 3600 * 1000;       // skip auto-refresh if saved data is newer
  var REFRESH_BUDGET_MS = 120000;       // start the dashboard anyway after this
  var META_ACCOUNT = '393755098858583'; // Diamond Headquarters Private Limited
  var EXCLUDED = ['Design strategy - customer designs - Leads - 300725', 'Hiring_Mum_140126',
    'New Awareness Campaign', 'TOF_CBO_CNV_290924', 'TOF_CBO_PUNE_AWA_100926', 'Testing-creator-whatsapp CTA'];
  var MARKETING_CHANNELS = ['Instagram', 'Facebook', 'Google', 'Website', 'Influencer Campaign',
    'Marketing Referals', 'Virtual Appointment'];
  var STORES = ['andheri', 'borivali', 'sadashivpeth', 'bundgarden', 'virtual'];
  var PUNE_STORES = ['sadashivpeth', 'bundgarden'];
  // Revenue comes from Shopify orders from this day on (Zoho deal amounts before it).
  var SALES_START = '2026-11-30';
  // Shopify location ids (an order's store_location attribute) to dashboard stores.
  // The online store has no dashboard store of its own, so it counts as Virtual.
  var SHOPIFY_LOCATIONS = {
    '111439315223': 'andheri',      // RINGS & I - Andheri West
    '93959356695': 'borivali',      // RINGS & I - Borivali West
    '113799889175': 'sadashivpeth', // RINGS & I - Pune
    '119658381591': 'bundgarden',   // RINGS & I -Bund Garden Pune
    '115569623319': 'virtual',      // RINGS & I - Virtual Store
    '114690785559': 'virtual'       // RINGS & I - Online Store
  };
  var PLACEMENT_LABELS = {
    feed: 'Feed', instagram_stories: 'Instagram Stories', instagram_reels: 'Instagram Reels',
    instagram_explore_grid_home: 'Explore home', instagram_explore: 'Explore', facebook_reels: 'Facebook Reels',
    facebook_reels_overlay: 'Ads on Facebook Reels', threads_feed: 'Threads feed', facebook_stories: 'Facebook Stories',
    instream_video: 'In-stream reels', profile_feed: 'Facebook profile feed', notification: 'Facebook notifications',
    messenger_stories: 'Messenger Stories', marketplace: 'Marketplace', instagram_search: 'Instagram search results',
    search: 'Search results', an_classic: 'Native, banner and interstitial', rewarded_video: 'Rewarded video',
    biz_disco_feed: 'Business Explore', status: 'Status', right_hand_column: 'Right column', unknown: 'Unknown'
  };

  // ------------------------------------------------------------------ helpers
  function todayIST() { return new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10); }
  function addDays(d, n) { var x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); }
  function eachDate(a, b) { var out = []; for (var d = a; d <= b; d = addDays(d, 1)) out.push(d); return out; }
  function maxD(a, b) { return a > b ? a : b; }
  function num(v) {
    if (v == null) return 0;
    if (typeof v === 'object') {
      if (Array.isArray(v.values)) return v.values.length ? num(v.values[0].value) : 0;
      return num(v.value);
    }
    var n = parseFloat(v); return isFinite(n) ? n : 0;
  }
  // Meta 'results' are appointments only when the ad set optimises for the
  // booking conversion; awareness ad sets report ThruPlays there instead.
  function appts(res) {
    if (!res || typeof res !== 'object') return 0;
    if (res.indicator && !/offsite_conversion|schedule|lead/i.test(res.indicator)) return 0;
    return num(res);
  }
  function r2(n) { return Math.round(n * 100) / 100; }
  function groupSum(rows, keyFn, baseFn, fields) {
    var m = new Map();
    rows.forEach(function (r) {
      var k = keyFn(r), acc = m.get(k);
      if (!acc) { acc = baseFn(r); fields.forEach(function (f) { acc[f] = 0; }); m.set(k, acc); }
      fields.forEach(function (f) { acc[f] += r[f] || 0; });
    });
    return Array.from(m.values());
  }
  function randomId(n) { var s = '', c = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'; for (var i = 0; i < n; i++) s += c[Math.floor(Math.random() * c.length)]; return s; }
  function withTimeout(p, ms) { return Promise.race([p, new Promise(function (res) { setTimeout(function () { res(null); }, ms); })]); }

  // ----------------------------------------------------------- classification
  function makeClassifier(classify) {
    return function (campaign, adset) {
      var key = campaign + '|' + adset;
      if (classify.adsets[key]) return classify.adsets[key];
      var both = (campaign + ' ' + adset).toLowerCase(), region;
      if (/virtual/.test(both)) region = 'virtual';
      else if (/pune|sadashiv|bund ?garden/.test(both)) region = 'pune';
      else if (/mumbai|andheri|borivali/.test(both)) region = 'mumbai';
      else region = classify.campaigns[campaign] || 'mumbai';
      var out = { region: region, sub_type: region === 'virtual' ? 'winning' : (/test/.test(both) ? 'testing' : 'winning') };
      classify.adsets[key] = out;
      return out;
    };
  }
  function subregionOf(classify, adset) {
    if (classify.subregions[adset]) return classify.subregions[adset];
    return /hyd|blr|bangalore|bengaluru|domestic|\bdom\b/i.test(adset || '') ? 'domestic' : 'nri';
  }
  function storeOf(ws) {
    ws = ws || '';
    if (/andheri/i.test(ws)) return 'andheri';
    if (/borivali/i.test(ws)) return 'borivali';
    if (/bund ?garden/i.test(ws)) return 'bundgarden';
    if (/sadashiv|pune/i.test(ws)) return 'sadashivpeth';
    if (/virtual/i.test(ws)) return 'virtual';
    return null;
  }

  // ------------------------------------------------------------------- Meta
  async function metaAll(mcp, args) {
    var rows = [], cursor = null;
    for (var page = 0; page < 60; page++) {
      var input = Object.assign({}, args);
      if (cursor) input.cursor = cursor;
      var res = await mcp.callTool('Meta Ads', 'ads_get_ad_entities', input, { cache: false });
      var p = res.payload;
      if (typeof p === 'string') { try { p = JSON.parse(p); } catch (e) { throw new Error('Meta: unexpected reply'); } }
      var ents = p && p.ad_entities;
      if (typeof ents === 'string') ents = JSON.parse(ents);
      rows = rows.concat(ents || []);
      cursor = p && p.pagination && p.pagination.next_cursor;
      if (!cursor) break;
    }
    return rows;
  }

  async function fetchMeta(mcp, since, until) {
    var cid = randomId(20);
    var common = {
      ad_account_id: META_ACCOUNT, time_range: JSON.stringify({ since: since, until: until }), time_increment: '1',
      filtering: [{ field: 'impressions', operator: 'GREATER_THAN', value: ['0'] }], limit: 500,
      reporting_purpose: ['metric_lookup'], include_additional_context: false,
      client_conversation_id: cid, advertiser_job: 'report_measure_or_look_up'
    };
    var adsets = await metaAll(mcp, Object.assign({}, common, { level: 'adset',
      fields: ['name', 'campaign_name', 'amount_spent', 'impressions', 'reach', 'link_click', 'results', '3_second_video_plays'] }));
    var ads = await metaAll(mcp, Object.assign({}, common, { level: 'ad',
      fields: ['name', 'campaign_name', 'adset_name', 'amount_spent', 'impressions', 'reach', 'link_click', 'results',
        'video_play_actions', 'video_p25_watched_actions', 'video_p50_watched_actions', 'video_p75_watched_actions',
        'video_p95_watched_actions', 'video_p100_watched_actions', 'video_avg_time_watched_actions', 'post_engagement'] }));
    var places = await metaAll(mcp, Object.assign({}, common, { level: 'adset', breakdowns: ['publisher_platform', 'platform_position'],
      fields: ['name', 'campaign_name', 'amount_spent', 'impressions', 'reach', 'link_click', 'results', '3_second_video_plays',
        'video_thruplay_watched_actions'] }));
    // Account-level month totals (reach can't be added up across days).
    var months = {};
    var mset = {}; mset[since.slice(0, 7)] = 1; mset[until.slice(0, 7)] = 1;
    for (var m in mset) {
      var start = m + '-01', end = addDays(addDays(start, 32).slice(0, 7) + '-01', -1);
      if (end > until) end = until;
      var acct = await metaAll(mcp, { ad_account_id: META_ACCOUNT, level: 'ad_account',
        time_range: JSON.stringify({ since: start, until: end }), fields: ['reach', 'impressions', 'amount_spent', 'cpm'],
        reporting_purpose: ['metric_lookup'], include_additional_context: false, client_conversation_id: cid,
        advertiser_job: 'report_measure_or_look_up' });
      var a = acct[0] || {};
      months[m] = { period_start: start, period_end: end, reach: num(a.reach), impressions: num(a.impressions),
        spend: num(a.amount_spent), cpm: num(a.cpm), campaigns: null };
    }
    return { adsets: adsets, ads: ads, places: places, months: months };
  }

  // Turn raw Meta rows into per-day pieces (already classified).
  function shapeMeta(raw, classify) {
    var cls = makeClassifier(classify), days = {};
    function day(d) { return days[d] || (days[d] = { adset: [], creative: [], placement: [], excluded: 0 }); }
    var threeSec = {};
    raw.adsets.forEach(function (r) {
      var d = r.date_start, spend = num(r.amount_spent);
      if (!d) return;
      if (EXCLUDED.indexOf(r.campaign_name) >= 0) { day(d).excluded += spend; return; }
      var imp = num(r.impressions);
      if (!imp && !spend) return;
      var c = cls(r.campaign_name, r.name);
      var vv = num(r['3_second_video_plays']);
      threeSec[d + '|' + r.campaign_name + '|' + r.name] = vv;
      day(d).adset.push({ date: d, campaign: r.campaign_name, adset: r.name, region: c.region, sub_type: c.sub_type,
        subregion: c.region === 'virtual' ? subregionOf(classify, r.name) : null,
        spend: spend, impressions: imp, link_clicks: num(r.link_click), meta_appointments: appts(r.results),
        reach: num(r.reach), video_views: vv });
    });
    // Ads: 3-second plays only exist at ad-set level, so share each ad set's
    // plays across its ads in proportion to their video plays.
    var playsPerAdset = {};
    raw.ads.forEach(function (r) {
      var k = r.date_start + '|' + r.campaign_name + '|' + r.adset_name;
      playsPerAdset[k] = (playsPerAdset[k] || 0) + num(r.video_play_actions);
    });
    raw.ads.forEach(function (r) {
      var d = r.date_start;
      if (!d || EXCLUDED.indexOf(r.campaign_name) >= 0) return;
      var imp = num(r.impressions), spend = num(r.amount_spent);
      if (!imp && !spend) return;
      var k = d + '|' + r.campaign_name + '|' + r.adset_name, plays = num(r.video_play_actions);
      var vv = playsPerAdset[k] ? (threeSec[k] || 0) * plays / playsPerAdset[k] : 0;
      day(d).creative.push({ date: d, ad_name: r.name, campaign: r.campaign_name, adset: r.adset_name,
        spend: spend, impressions: imp, link_clicks: num(r.link_click), meta_appointments: appts(r.results),
        video_views: Math.round(vv), video_plays_25: num(r.video_p25_watched_actions), video_plays_50: num(r.video_p50_watched_actions),
        video_plays_75: num(r.video_p75_watched_actions), video_plays_95: num(r.video_p95_watched_actions),
        video_plays_100: num(r.video_p100_watched_actions), video_avg_play_time: num(r.video_avg_time_watched_actions),
        instagram_profile_visits: 0, post_shares: 0, post_engagements: num(r.post_engagement) });
    });
    raw.places.forEach(function (r) {
      var d = r.date_start;
      if (!d || EXCLUDED.indexOf(r.campaign_name) >= 0) return;
      var imp = num(r.impressions), spend = num(r.amount_spent);
      if (!imp && !spend) return;
      var c = cls(r.campaign_name, r.name), pos = r.platform_position || 'unknown';
      day(d).placement.push({ date: d, placement: PLACEMENT_LABELS[pos] || pos.replace(/_/g, ' ').replace(/^\w/, function (x) { return x.toUpperCase(); }),
        sub_type: c.sub_type, region: c.region, reach: num(r.reach), impressions: imp, spend: spend,
        results: appts(r.results), clicks: num(r.link_click), hook_views: num(r['3_second_video_plays']),
        engagement_views: num(r.video_thruplay_watched_actions) });
    });
    Object.keys(days).forEach(function (d) {
      days[d].placement = groupSum(days[d].placement, function (p) { return [p.placement, p.sub_type, p.region].join('|'); },
        function (p) { return { date: p.date, placement: p.placement, sub_type: p.sub_type, region: p.region }; },
        ['reach', 'impressions', 'spend', 'results', 'clicks', 'hook_views', 'engagement_views']);
    });
    return days;
  }

  // ------------------------------------------------------------------- Zoho
  async function coqlAll(mcp, query) {
    var out = [];
    for (var off = 0; off < 20000; off += 2000) {
      var res = await mcp.callTool('Zoho CRM', 'executeCOQLQuery', { body: { select_query: query + ' limit ' + off + ', 2000' } }, { cache: false });
      var p = res.payload;
      if (typeof p === 'string') { try { p = JSON.parse(p); } catch (e) { break; } }
      var inner = p && p.data && p.data.data !== undefined ? p.data : p;
      var rows = inner && Array.isArray(inner.data) ? inner.data : [];
      out = out.concat(rows);
      if (!(inner && inner.info && inner.info.more_records)) break;
    }
    return out;
  }

  async function fetchZoho(mcp, since, until) {
    var range = "between '" + since + "T00:00:00+05:30' and '" + until + "T23:59:59+05:30'";
    var events = await coqlAll(mcp, 'select Start_DateTime, ZBooking_Workspace, ZBooking_Visit_Type, Meeting_Status, Converted, ' +
      'ZBooking_Lead_Channel, Deal_Amount, Event_Title from Events where Start_DateTime ' + range);
    var created = await coqlAll(mcp, "select Created_Time from Events where ((Created_Time " + range + ") and ZBooking_Visit_Type = 'Appointment')");
    var firsts = await coqlAll(mcp, 'select SV_First_Date, SV_ORG_Workspace, SV_ORG_Visit_Type from Contacts where SV_First_Date ' + range);
    return { events: events, created: created, firsts: firsts };
  }

  // Store numbers per day. Matches the Zoho reports:
  //  - Total visits  = completed Meetings (appointments + walk-ins) by studio.
  //  - First visits  = Contacts whose first store visit (SV_First_Date) fell on
  //                    that day, by first studio and visit type.
  function shapeZoho(raw, since, until) {
    var days = {};
    eachDate(since, until).forEach(function (d) {
      var rows = {};
      STORES.forEach(function (s) {
        rows[s] = { date: d, store: s, appointments_booked: 0, visits_from_appointment: 0, direct_walkins_marketing: 0,
          direct_walkins_organic: 0, total_visits: 0, conversions: 0, total_first_visits: 0, revenue: 0,
          crm_first_walkins: 0, crm_first_appt_to_visit: 0, direct_walkins: 0 };
      });
      days[d] = { ops: rows, appts: 0 };
    });
    raw.events.forEach(function (m) {
      var d = String(m.Start_DateTime || '').slice(0, 10), s = storeOf(m.ZBooking_Workspace);
      if (!days[d] || !s) return;
      var row = days[d].ops[s], done = m.Meeting_Status === 'Completed';
      if (m.ZBooking_Visit_Type === 'Appointment') {
        // Appointments Scheduled leaves out cancelled meetings and test bookings
        // (title containing "test", any case).
        if (m.Meeting_Status === 'Cancelled' || /test/i.test(m.Event_Title || '')) return;
        row.appointments_booked++;
        if (done) row.visits_from_appointment++;
      } else if (done) {
        row.direct_walkins++;
        if (MARKETING_CHANNELS.indexOf(m.ZBooking_Lead_Channel) >= 0) row.direct_walkins_marketing++;
        else row.direct_walkins_organic++;
      }
      if (done && m.Converted === 'Yes') { row.conversions++; row.revenue += num(m.Deal_Amount); }
    });
    raw.created.forEach(function (m) {
      var d = String(m.Created_Time || '').slice(0, 10);
      if (days[d]) days[d].appts++;
    });
    raw.firsts.forEach(function (c) {
      var d = String(c.SV_First_Date || '').slice(0, 10), s = storeOf(c.SV_ORG_Workspace);
      if (!days[d] || !s) return;
      var row = days[d].ops[s];
      if (c.SV_ORG_Visit_Type === 'Appointment') row.crm_first_appt_to_visit++; else row.crm_first_walkins++;
    });
    Object.keys(days).forEach(function (d) {
      days[d].ops = STORES.map(function (s) {
        var r = days[d].ops[s];
        r.total_visits = r.visits_from_appointment + r.direct_walkins;
        r.total_first_visits = r.crm_first_walkins + r.crm_first_appt_to_visit;
        return r;
      });
    });
    return days;
  }

  // ---------------------------------------------------------------- Shopify
  function resParts(res) {
    return [res.structuredContent || res.payload].concat((res.content || []).filter(function (b) { return b && b.type === 'text'; }).map(function (b) { return b.text; }));
  }
  async function fetchShopify(mcp, since, until) {
    var q = 'FROM sessions SHOW online_store_visitors, sessions TIMESERIES day SINCE ' + since + ' UNTIL ' + until;
    var res;
    try { res = await mcp.callTool('Shopify', 'run-analytics-query', { query: q }, { cache: false }); }
    catch (e) {
      res = await mcp.callTool('Shopify', 'graphql_query', { query: '{ shopifyqlQuery(query: "' + q + '") { parseErrors tableData { columns { name dataType } rows } } }' }, { cache: false });
    }
    return parseShopify(resParts(res), since, until);
  }

  // Orders created in [since, until] (India time). Page with variables.after = pageInfo.endCursor.
  function ordersQuery(since, until) {
    return 'query($after: String) { orders(first: 50, after: $after, sortKey: CREATED_AT, query: "created_at:>=\'' + since +
      'T00:00:00+05:30\' created_at:<=\'' + until + 'T23:59:59+05:30\'") { pageInfo { hasNextPage endCursor } ' +
      'nodes { name createdAt cancelledAt test totalPriceSet { shopMoney { amount } } customAttributes { key value } ' +
      'lineItems(first: 10) { nodes { customAttributes { key value } } } } } }';
  }
  function ordersPage(part) {
    if (typeof part === 'string') { try { part = JSON.parse(part); } catch (e) { return null; } }
    var o = part && (part.data ? part.data.orders : part.orders);
    return o && Array.isArray(o.nodes) ? o : null;
  }
  async function fetchShopifyOrders(mcp, since, until) {
    var pages = [], after = null;
    for (var i = 0; i < 40; i++) {
      var res = await mcp.callTool('Shopify', 'graphql_query', { query: ordersQuery(since, until), variables: after ? { after: after } : {} }, { cache: false });
      var page = null; resParts(res).some(function (p) { return (page = ordersPage(p)); });
      if (!page) throw new Error('Shopify orders: unreadable reply');
      pages.push(page);
      if (!page.pageInfo || !page.pageInfo.hasNextPage) break;
      after = page.pageInfo.endCursor;
    }
    return shapeShopifyOrders(pages, since, until);
  }

  // Revenue per day and store from Shopify orders. An order's value is the sum of its
  // line items' _total_payment_amount (the full order value; the order total is only
  // the advance). Store = the order's store_location (where it was sold).
  function shapeShopifyOrders(parts, since, until) {
    var days = {}, stats = { orders: 0, skipped: 0, no_value: 0, no_store: 0 };
    eachDate(since, until).forEach(function (d) {
      var stores = {}; STORES.forEach(function (s) { stores[s] = { revenue: 0, orders: 0 }; });
      days[d] = { stores: stores };
    });
    parts.forEach(function (p) {
      var page = ordersPage(p); if (!page) return;
      page.nodes.forEach(function (o) {
        if (o.cancelledAt || o.test) { stats.skipped++; return; }
        var d = new Date(new Date(o.createdAt).getTime() + 330 * 60000).toISOString().slice(0, 10);
        if (!days[d]) return;
        var attrs = {}; (o.customAttributes || []).forEach(function (a) { attrs[a.key] = a.value; });
        var loc = String(attrs.store_location || attrs.pickup_location_id || '').split('/').pop();
        var store = SHOPIFY_LOCATIONS[loc];
        if (!store) { stats.no_store++; store = 'virtual'; }
        var value = 0, found = false;
        ((o.lineItems && o.lineItems.nodes) || []).forEach(function (li) {
          (li.customAttributes || []).forEach(function (a) { if (a.key === '_total_payment_amount') { value += num(a.value); found = true; } });
        });
        if (!found) { stats.no_value++; value = num(o.totalPriceSet && o.totalPriceSet.shopMoney && o.totalPriceSet.shopMoney.amount); }
        days[d].stores[store].revenue += value;
        days[d].stores[store].orders++;
        stats.orders++;
      });
    });
    return { days: days, stats: stats };
  }

  // Finds daily visitors/sessions in a Shopify analytics reply, whatever its layout.
  function parseShopify(parts, since, until) {
    var found = {};
    // The reply's exact layout isn't documented: look for rows that carry a
    // day plus visitors/sessions, as objects or as arrays with column names.
    function visit(node, cols) {
      if (!node || typeof node !== 'object') {
        if (typeof node === 'string' && /online_store_visitors/.test(node)) { try { visit(JSON.parse(node)); } catch (e) {} }
        return;
      }
      if (Array.isArray(node)) { node.forEach(function (n) { visit(n, cols); }); return; }
      var names = node.columns && Array.isArray(node.columns) ? node.columns.map(function (c) { return typeof c === 'string' ? c : (c.name || c.field); }) : cols;
      var day = node.day || node.date || node.Day;
      if (day && ('online_store_visitors' in node || 'sessions' in node)) {
        found[String(day).slice(0, 10)] = { visitors: Math.round(num(node.online_store_visitors)), sessions: Math.round(num(node.sessions)) };
        return;
      }
      if (Array.isArray(node.rows) && names) {
        node.rows.forEach(function (row) {
          if (Array.isArray(row)) {
            var o = {}; names.forEach(function (n, i) { o[n] = row[i]; }); visit(o, names);
          } else visit(row, names);
        });
      }
      Object.keys(node).forEach(function (k) { if (k !== 'rows' && k !== 'columns') visit(node[k], names); });
    }
    parts.forEach(function (p) { visit(p); });
    var out = {};
    Object.keys(found).forEach(function (d) { if (d >= since && d <= until) out[d] = found[d]; });
    if (!Object.keys(out).length) throw new Error('Shopify returned no daily sessions');
    return out;
  }

  // ------------------------------------------------------------ merge to DATA
  function buildData(hist, liveDays, months) {
    var D = {};
    Object.keys(hist).forEach(function (k) { D[k] = hist[k]; });
    D.meta = JSON.parse(JSON.stringify(hist.meta));
    D.stores = JSON.parse(JSON.stringify(hist.stores));
    var classify = JSON.parse(JSON.stringify(hist.classify));
    var cls = makeClassifier(classify);
    var dates = Object.keys(liveDays).sort();
    var metaDates = dates.filter(function (d) { return d > HIST_END && liveDays[d].meta; });
    var opsDates = dates.filter(function (d) { return liveDays[d].ops; });
    var webDates = dates.filter(function (d) { return d > HIST_END && liveDays[d].web; });
    var mset = {}; metaDates.forEach(function (d) { mset[d] = 1; });
    var oset = {}; opsDates.forEach(function (d) { oset[d] = 1; });
    var wset = {}; webDates.forEach(function (d) { wset[d] = 1; });

    function replace(name, keep, add) { D[name] = hist[name].filter(keep).concat(add); }

    // Meta
    var adsetRows = [], creativeRows = [], placeRows = [], excluded = 0;
    metaDates.forEach(function (d) {
      var m = liveDays[d].meta;
      adsetRows = adsetRows.concat(m.adset || []);
      creativeRows = creativeRows.concat((m.creative || []).map(function (r) { return Object.assign({}, r); }));
      placeRows = placeRows.concat(m.placement || []);
      excluded += m.excluded || 0;
    });
    var base = ['spend', 'impressions', 'link_clicks', 'meta_appointments', 'reach', 'video_views'];
    var notMeta = function (r) { return !mset[r.date]; };
    replace('adset_daily', notMeta, adsetRows.map(function (r) {
      return { date: r.date, campaign: r.campaign, adset: r.adset, region: r.region, sub_type: r.sub_type,
        spend: r2(r.spend), impressions: r.impressions, link_clicks: r.link_clicks, meta_appointments: r.meta_appointments,
        reach: r.reach, video_views: r.video_views };
    }));
    replace('campaign_daily', notMeta, groupSum(adsetRows, function (r) { return [r.date, r.campaign, r.region, r.sub_type].join('|'); },
      function (r) { return { date: r.date, campaign: r.campaign, region: r.region, sub_type: r.sub_type }; }, base));
    replace('daily_spend', notMeta, groupSum(adsetRows, function (r) { return [r.date, r.region, r.sub_type].join('|'); },
      function (r) { return { date: r.date, region: r.region, sub_type: r.sub_type }; }, base));
    replace('virtual_daily', notMeta, groupSum(adsetRows.filter(function (r) { return r.region === 'virtual'; }),
      function (r) { return r.date + '|' + r.subregion; }, function (r) { return { date: r.date, subregion: r.subregion }; }, base));
    replace('placement_daily', notMeta, placeRows);

    // Creatives keep the numeric ids the dashboard already uses; new ads get
    // the next ids in a fixed order so every viewer sees the same numbering.
    var cmeta = hist.creative_meta.map(function (c) { return Object.assign({}, c); });
    var byKey = new Map(cmeta.map(function (c) { return [c.ad_name + '|' + c.campaign + '|' + c.adset, c]; }));
    var nextId = cmeta.reduce(function (m, c) { return Math.max(m, c.id); }, 0) + 1;
    creativeRows.slice().sort(function (a, b) {
      var ka = a.date + '|' + a.ad_name + '|' + a.campaign + '|' + a.adset, kb = b.date + '|' + b.ad_name + '|' + b.campaign + '|' + b.adset;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    }).forEach(function (r) {
      var key = r.ad_name + '|' + r.campaign + '|' + r.adset, c = byKey.get(key);
      if (!c) {
        var k = cls(r.campaign, r.adset);
        c = { id: nextId++, ad_name: r.ad_name, campaign: r.campaign, adset: r.adset, region: k.region, sub_type: k.sub_type,
          virtual_subregion: k.region === 'virtual' ? subregionOf(classify, r.adset) : null,
          first_day: r.date, last_day: r.date, last_spend_day: null };
        byKey.set(key, c); cmeta.push(c);
      }
      r.id = c.id;
      if (r.date < c.first_day) c.first_day = r.date;
      if (r.impressions > 0 && r.date > c.last_day) c.last_day = r.date;
      if (r.spend > 0 && (!c.last_spend_day || r.date > c.last_spend_day)) c.last_spend_day = r.date;
    });
    D.creative_meta = cmeta;
    var cfields = ['spend', 'impressions', 'link_clicks', 'meta_appointments', 'video_views', 'video_plays_25', 'video_plays_50',
      'video_plays_75', 'video_plays_95', 'video_plays_100', 'video_avg_play_time', 'instagram_profile_visits', 'post_shares', 'post_engagements'];
    replace('creative_daily', notMeta, groupSum(creativeRows, function (r) { return r.date + '|' + r.id; },
      function (r) { return { date: r.date, id: r.id }; }, cfields).map(function (r) { r.spend = r2(r.spend); return r; }));

    // Zoho: days after the history are replaced for every store; from Bund
    // Garden's opening up to the history's end only the two Pune studios are.
    var opsAdd = [];
    opsDates.forEach(function (d) {
      var sales = d >= SALES_START && liveDays[d].sales ? liveDays[d].sales.stores : null;
      liveDays[d].ops.forEach(function (r) {
        if (!(d > HIST_END || PUNE_STORES.indexOf(r.store) >= 0)) return;
        // From SALES_START, revenue is Shopify's full order value; conversions stay Zoho's.
        // Orders = Shopify orders placed (shown beside Customers = Zoho conversions).
        if (sales) r = Object.assign({}, r, { revenue: Math.round(sales[r.store] ? sales[r.store].revenue : 0),
          orders: sales[r.store] ? sales[r.store].orders : 0 });
        opsAdd.push(r);
      });
    });
    var bundZero = function (d) {
      return { date: d, store: 'bundgarden', appointments_booked: 0, visits_from_appointment: 0, direct_walkins_marketing: 0,
        direct_walkins_organic: 0, total_visits: 0, conversions: 0, total_first_visits: 0, revenue: 0, crm_first_walkins: 0,
        crm_first_appt_to_visit: 0, direct_walkins: 0 };
    };
    var histDates = {};
    hist.daily_ops.forEach(function (r) { histDates[r.date] = 1; });
    var zeros = Object.keys(histDates).filter(function (d) { return !oset[d]; }).map(bundZero);
    replace('daily_ops', function (r) {
      if (!oset[r.date]) return true;
      if (r.date > HIST_END) return false;
      return PUNE_STORES.indexOf(r.store) < 0;
    }, opsAdd.concat(zeros));
    // Days without Shopify order data (before SALES_START, or a day whose orders
    // haven't been fetched yet) show Orders = Customers (Zoho conversions).
    D.daily_ops = D.daily_ops.map(function (r) {
      return typeof r.orders === 'number' ? r : Object.assign({}, r, { orders: r.conversions || 0 });
    });
    replace('daily_appointments_total', function (r) { return !(r.date > HIST_END && oset[r.date]); },
      opsDates.filter(function (d) { return d > HIST_END; }).map(function (d) { return { date: d, appointments: liveDays[d].appts }; }));

    // Shopify
    replace('daily_website', function (r) { return !wset[r.date]; },
      webDates.map(function (d) { return { date: d, visitors: liveDays[d].web.visitors, sessions: liveDays[d].web.sessions }; }));

    // meta block
    var meta = D.meta;
    var lastMeta = metaDates.length ? metaDates[metaDates.length - 1] : null;
    var lastOps = opsDates.length ? opsDates[opsDates.length - 1] : null;
    if (lastMeta) meta.meta_data_through = maxD(meta.meta_data_through || '', lastMeta);
    if (lastOps && lastOps > (meta.ops_data_through || '')) { meta.ops_data_through = lastOps; meta.appt_data_through = lastOps; }
    var latest = [meta.date_max, lastMeta, lastOps].filter(Boolean).sort().pop();
    meta.date_max = latest; meta.generated = latest;
    meta.excluded_spend = r2((meta.excluded_spend || 0) + excluded);
    if (months) {
      var mk = Object.keys(months).sort();
      if (mk.length && meta.date_max && meta.date_max.slice(0, 7) === mk[mk.length - 1]) meta.blended_month = months[mk[mk.length - 1]];
    }
    // keep classify for anything else that reads it
    D.classify = classify;
    return D;
  }

  // ------------------------------------------------------------------- UI bits
  var statusEl = null, pillEl = null;
  function loginStatus(text) {
    if (!statusEl) {
      var box = document.querySelector('.login-box') || document.getElementById('loginScreen');
      if (!box) return;
      statusEl = document.createElement('div');
      statusEl.style.cssText = 'margin-top:12px;font-size:12px;color:#6b7280;text-align:center;line-height:1.5';
      box.appendChild(statusEl);
    }
    statusEl.textContent = text;
  }
  function setLoginBusy(on) {
    var btn = document.querySelector('.login-submit');
    if (btn) { btn.disabled = on; btn.style.opacity = on ? '0.6' : ''; }
  }
  function showPill(state) {
    if (!pillEl) {
      pillEl = document.createElement('div');
      pillEl.style.cssText = 'position:fixed;left:' + (window.innerWidth > 900 ? 248 : 16) + 'px;bottom:16px;z-index:9999;background:#fff;border:1px solid #e5e7eb;' +
        'border-radius:999px;padding:6px 8px 6px 12px;font:12px/1.4 Inter,system-ui,sans-serif;color:#374151;' +
        'box-shadow:0 2px 8px rgba(0,0,0,.08);display:flex;gap:8px;align-items:center';
      document.body.appendChild(pillEl);
    }
    pillEl.textContent = '';
    var label = document.createElement('span');
    var parts = ['meta', 'zoho', 'shopify'].map(function (k) {
      var s = state.sources[k];
      var name = { meta: 'Meta', zoho: 'Zoho', shopify: 'Shopify' }[k];
      return name + (s ? (s.ok ? ' ✓' : ' ✗') : ' –');
    });
    label.textContent = (state.updatedAt ? 'Live data ' + new Date(state.updatedAt).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) + ' · ' : 'History only · ') + parts.join('  ');
    var errs = Object.keys(state.sources).filter(function (k) { return state.sources[k] && !state.sources[k].ok; })
      .map(function (k) { return k + ': ' + state.sources[k].error; });
    if (errs.length) label.title = errs.join('\n');
    pillEl.appendChild(label);
    if (!state.canRefresh) return; // published copy: refreshed every morning, no button
    var btn = document.createElement('button');
    btn.textContent = state.busy ? 'Refreshing…' : 'Refresh';
    btn.disabled = !!state.busy || !state.canRefresh;
    btn.title = state.canRefresh ? 'Fetch the latest from Meta, Zoho and Shopify' : 'Connect Meta Ads, Zoho CRM and Shopify in Claude to refresh';
    btn.style.cssText = 'border:0;background:#4f46e5;color:#fff;border-radius:999px;padding:4px 10px;font:inherit;cursor:pointer';
    btn.onclick = function () { manualRefresh(); };
    pillEl.appendChild(btn);
  }

  // ------------------------------------------------------------------ storage
  var db = null, mcp = null, hist = null, liveDays = {}, months = {}, state = { sources: {}, updatedAt: null, canRefresh: false };

  async function loadSaved() {
    var out = { days: {}, months: {}, status: null };
    if (db) {
      try {
        var snap = await withTimeout(db.collection('days').get(), 10000);
        // Saved documents arrive frozen: copy them so they can be worked on.
        var copy = function (doc) { return JSON.parse(JSON.stringify(doc.data())); };
        if (snap) snap.docs.forEach(function (doc) { if (doc.exists) out.days[doc.id] = copy(doc); });
        var ms = await withTimeout(db.collection('months').get(), 10000);
        if (ms) ms.docs.forEach(function (doc) { if (doc.exists) out.months[doc.id] = copy(doc); });
        var st = await withTimeout(db.doc('status/last').get(), 10000);
        if (st && st.exists) out.status = copy(st);
      } catch (e) { console.warn('Saved data unavailable', e); }
    }
    // A published copy (GitHub Pages) carries its data in data/live.json,
    // rebuilt every morning.
    try {
      var lr = await fetch('data/live.json', { cache: 'no-cache' });
      if (lr.ok) {
        var lj = await lr.json();
        Object.keys(lj.days || {}).forEach(function (d) {
          if (!out.days[d] || (lj.days[d].updated_at || '') > (out.days[d].updated_at || '')) out.days[d] = lj.days[d];
        });
        Object.keys(lj.months || {}).forEach(function (m) { if (!out.months[m]) out.months[m] = lj.months[m]; });
        if (lj.status && (!out.status || lj.status.updatedAt > out.status.updatedAt)) out.status = lj.status;
      }
    } catch (e) {}
    try {
      var local = sessionStorage.getItem('rni_live');
      if (local) {
        var l = JSON.parse(local);
        Object.keys(l.days || {}).forEach(function (d) {
          if (!out.days[d] || (l.days[d].updated_at || '') > (out.days[d].updated_at || '')) out.days[d] = l.days[d];
        });
        Object.assign(out.months, l.months || {});
        if (!out.status || (l.status && l.status.updatedAt > out.status.updatedAt)) out.status = l.status;
      }
    } catch (e) {}
    return out;
  }

  async function save(newDays, newMonths, status) {
    var wroteShared = false;
    if (db) {
      try {
        for (var d in newDays) await db.doc('days/' + d).set(newDays[d]);
        for (var m in newMonths) await db.doc('months/' + m).set(newMonths[m]);
        await db.doc('status/last').set(status);
        wroteShared = true;
      } catch (e) { console.warn('Could not save for other viewers', e); }
    }
    if (!wroteShared) {
      try { sessionStorage.setItem('rni_live', JSON.stringify({ days: liveDays, months: months, status: status })); } catch (e) {}
    }
  }

  // ------------------------------------------------------------------ refresh
  async function refresh() {
    var today = addDays(todayIST(), -1); // last complete day (yesterday, IST)
    var metaStart = addDays(today, -(REFETCH_DAYS - 1)), zohoStart = addDays(today, -(ZOHO_REFETCH_DAYS - 1));
    eachDate(addDays(HIST_END, 1), today).forEach(function (d) {
      var x = liveDays[d];
      if (!x || !x.meta) metaStart = d < metaStart ? d : metaStart;
      if (!x || !x.ops) zohoStart = d < zohoStart ? d : zohoStart;
    });
    eachDate(PUNE_SPLIT_START, HIST_END).forEach(function (d) { if (!liveDays[d] || !liveDays[d].ops) zohoStart = d < zohoStart ? d : zohoStart; });
    metaStart = maxD(maxD(metaStart, addDays(HIST_END, 1)), addDays(today, -MAX_WINDOW_DAYS));
    zohoStart = maxD(maxD(zohoStart, PUNE_SPLIT_START), addDays(today, -MAX_WINDOW_DAYS));
    var webStart = metaStart, salesStart = metaStart;
    eachDate(addDays(HIST_END, 1), today).forEach(function (d) {
      var x = liveDays[d];
      if (!x || !x.web) webStart = d < webStart ? d : webStart;
      if (d >= SALES_START && (!x || !x.sales)) salesStart = d < salesStart ? d : salesStart;
    });
    webStart = maxD(maxD(webStart, addDays(HIST_END, 1)), addDays(today, -MAX_WINDOW_DAYS));
    salesStart = maxD(maxD(salesStart, SALES_START), addDays(today, -MAX_WINDOW_DAYS));

    var now = new Date().toISOString(), changed = {}, newMonths = {}, sources = {};
    function dayRec(d) {
      if (!changed[d]) changed[d] = Object.assign({ date: d }, liveDays[d] || {});
      changed[d].updated_at = now;
      return changed[d];
    }
    var classify = JSON.parse(JSON.stringify(hist.classify));

    var jobs = [
      (async function () {
        loginStatus('Fetching Meta ads from ' + metaStart + '…');
        var raw = await fetchMeta(mcp, metaStart, today);
        var days = shapeMeta(raw, classify);
        eachDate(metaStart, today).forEach(function (d) { dayRec(d).meta = days[d] || { adset: [], creative: [], placement: [], excluded: 0 }; });
        Object.keys(raw.months).forEach(function (m) { newMonths[m] = raw.months[m]; });
        return 'meta';
      })(),
      (async function () {
        var raw = await fetchZoho(mcp, zohoStart, today);
        var days = shapeZoho(raw, zohoStart, today);
        Object.keys(days).forEach(function (d) {
          var r = dayRec(d); r.ops = days[d].ops;
          if (typeof r.appts !== 'number') r.appts = days[d].appts; // Appointments Booked is frozen once recorded
        });
        return 'zoho';
      })(),
      (async function () {
        var both = await Promise.allSettled([fetchShopify(mcp, webStart, today), fetchShopifyOrders(mcp, salesStart, today)]);
        if (both[0].status === 'fulfilled') { var web = both[0].value; Object.keys(web).forEach(function (d) { dayRec(d).web = web[d]; }); }
        if (both[1].status === 'fulfilled') { var sd = both[1].value.days; Object.keys(sd).forEach(function (d) { dayRec(d).sales = sd[d]; }); }
        var bad = both.map(function (r, i) { return r.status === 'rejected' ? ['visitors', 'orders'][i] + ': ' + ((r.reason && r.reason.message) || r.reason) : null; }).filter(Boolean);
        if (bad.length) throw new Error(bad.join('; '));
        return 'shopify';
      })()
    ];
    var names = ['meta', 'zoho', 'shopify'];
    var results = await Promise.allSettled(jobs);
    results.forEach(function (r, i) {
      sources[names[i]] = r.status === 'fulfilled' ? { ok: true } :
        { ok: false, error: (r.reason && (r.reason.code ? r.reason.code + ': ' : '') + (r.reason.message || r.reason)) || 'failed' };
    });
    Object.keys(changed).forEach(function (d) { liveDays[d] = changed[d]; });
    Object.assign(months, newMonths);
    var status = { updatedAt: now, sources: sources };
    if (Object.keys(changed).length) await save(changed, newMonths, status);
    return status;
  }

  async function manualRefresh() {
    if (!mcp) return;
    state.busy = true; showPill(state);
    try { await refresh(); } catch (e) { console.warn(e); }
    location.reload();
  }

  // --------------------------------------------------------------------- start
  function startApp() {
    try {
      window.__DATA__ = buildData(hist, liveDays, months);
    } catch (e) {
      // Never leave the dashboard unusable: fall back to the history alone.
      console.error('Could not merge live data', e);
      state.sources = { meta: { ok: false, error: 'merge failed: ' + e.message } };
      window.__DATA__ = buildData(hist, {}, {});
    }
    var s = document.createElement('script');
    s.src = 'app.js';
    s.onload = function () { setLoginBusy(false); loginStatus(''); showPill(state); };
    document.body.appendChild(s);
  }

  async function main() {
    setLoginBusy(true);
    loginStatus('Loading data…');
    var histP = fetch('data/history.json').then(function (r) { if (!r.ok) throw new Error('history ' + r.status); return r.json(); });
    var claudeApi = window.claude && window.claude.use ? window.claude : null;
    var dbP = claudeApi ? withTimeout(claudeApi.use('db'), 10000).catch(function () { return null; }) : Promise.resolve(null);
    var mcpP = claudeApi ? withTimeout(claudeApi.use('mcp'), 10000).catch(function () { return null; }) : Promise.resolve(null);
    hist = await histP;
    db = await dbP; mcp = await mcpP;
    var saved = await loadSaved();
    liveDays = saved.days; months = saved.months;
    if (saved.status) { state.sources = saved.status.sources || {}; state.updatedAt = saved.status.updatedAt; }
    state.canRefresh = !!mcp;

    var stale = !state.updatedAt || (Date.now() - new Date(state.updatedAt).getTime() > FRESH_MS);
    if (mcp && stale) {
      loginStatus('Fetching the latest from Meta, Zoho and Shopify… (you can enter your PIN meanwhile)');
      var st = await withTimeout(refresh().catch(function (e) { console.warn(e); return null; }), REFRESH_BUDGET_MS);
      if (st) { state.sources = st.sources; state.updatedAt = st.updatedAt; }
    }
    startApp();
  }

  main().catch(function (e) {
    console.error(e);
    loginStatus('Could not load the dashboard data: ' + (e.message || e));
  });

  // exposed for tests
  window.__RNI__ = { shapeMeta: shapeMeta, shapeZoho: shapeZoho, buildData: buildData, parseShopify: parseShopify,
    shapeShopifyOrders: shapeShopifyOrders, ordersQuery: ordersQuery,
    settings: { HIST_END: HIST_END, PUNE_SPLIT_START: PUNE_SPLIT_START, META_ACCOUNT: META_ACCOUNT, PLACEMENT_LABELS: PLACEMENT_LABELS,
      SALES_START: SALES_START } };
})();
