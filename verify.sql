SELECT revision FROM gateway_config;
SELECT count(*) AS products FROM products;
SELECT count(*) AS packages FROM releases;
SELECT count(*) AS nodes, sum(json_array_length(inventory)) AS inventory FROM download_nodes;
SELECT node,enabled,instance!='' AS bound,seen,json_array_length(inventory) AS assets,legacy,desired,applied,error
  FROM download_nodes LEFT JOIN node_config USING(node) ORDER BY node;
SELECT node,state,count(*) AS grants,sum(used) AS used,sum(lost) AS lost FROM download_grants GROUP BY node,state;
SELECT count(*) AS missing_config FROM download_nodes LEFT JOIN node_config USING(node) WHERE node_config.node IS NULL;
SELECT count(*) AS missing_product FROM releases LEFT JOIN products USING(product) WHERE products.product IS NULL;
PRAGMA foreign_key_check;
