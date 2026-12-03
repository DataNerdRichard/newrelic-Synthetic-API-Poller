const assert = require('assert');

// 1. Setup Configuration
//NR Config
const NR_INSERT_KEY = $secure.NEW_RELIC_INGEST_KEY;
const NR_EVENT_STORE = 'externalStatusPages';
const NR_ACCOUNT_ID = $secure.NR_ACCOUNT_ID;
const NR_DATA_SOURCE = 'NewRelic';

//API Configuration
const API_URL = 'https://status.newrelic.com/api/v2/summary.json';

const NR_URL = `https://insights-collector.newrelic.com/v1/accounts/${NR_ACCOUNT_ID}/events`; //This is the Events API for New Relic, you should not have to change it


// 2. Fetch data from the source API


$http.get(API_URL, function(err, response, body) {
  assert.equal(response.statusCode, 200, 'Status Page Fetch failed');

  const retrievedData = (typeof body === 'string') ? JSON.parse(body) : body;
  console.log('Data retrieved from API:', JSON.stringify(retrievedData));

// 3. Transform and Send to New Relic
// 3.a. Build a Group Table
  const groupMap = {};
  retrievedData.components.forEach(item => {
    if (item.group) groupMap[item.id]  = item.name;
  });

  
  const nrPayload = retrievedData.components
    .filter(item => !item.group)
    .map(item => {
      return {
        "eventType": NR_EVENT_STORE,
        "source": NR_DATA_SOURCE,
        "entityName": `${item.name}`,
        "parentGroup": groupMap[item.group_id] || "Global",
        "isOperational": item.status === 'operational' ? 1 : 0,
        "serviceName": `${NR_DATA_SOURCE} - ${item.name}`, // add an appName, serviceName, or appId (or entity.Name/entity.guid if known) if possible to cause entity synthesis
        ...item
      };
    });
  $http.post({
    uri: NR_URL,
    headers: {
      'Api-Key': NR_INSERT_KEY,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(nrPayload)
  }, function(nrErr, nrResponse, nrBody) {
    assert.equal(nrResponse.statusCode, 200, 'New Relic Event API failed');
    console.log('Successfully pushed to New Relic');
  });
});
