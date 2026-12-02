# Pega inbound service types

Tags: [doc] confirmed during research; [memory] confirm on the rule form.

## Contents
1. Service package
2. Service rule types
3. Listeners
4. Settings to collect

## 1. Service package (`Data-Admin-ServicePackage`)
- Context tab sets the **access group**, used to find the service rule and (stateless) the requestor's ruleset list. [doc]
- "Requires authentication" authenticates only on the first request for stateful pooled services; afterwards the operator's access group is used. [doc]
- Newer docs list basic, OAuth 2.0 and custom authentication. A Pooling tab configures requestor pooling. [doc]
- The package name is the first key part of every service rule in it. [doc]

## 2. Service rule types
Confirmed: REST (`Rule-Service-REST`, URL pattern `PRRestService/<package>/<class>/<URI template>`), HTTP, SOAP (WSDL generation),
Email, File (character files), Java. `Rule-Service-COM` is deprecated (use dotNET). [doc]
No individual source found for Service-MQ, Service-JMS, Service-EJB, Service-Portlet, Service-Custom. [memory]

## 3. Listeners (all data instances with no ruleset; a *Blocked* checkbox controls whether requestors start)
`Data-Admin-Connect-EmailListener`, `-FileListener`, `-JMSListener`, `-JMSMDBListener`, `-MQListener`. [doc]
- JMS MDB listeners were deprecated with EAR in 8.6 and dropped in 8.7. MQ listeners work only in a web-app deployment. [doc]

## 4. Settings to collect
| Item | Collect |
|---|---|
| Service-REST | URI template, methods, request/response data transforms, activity, package |
| Service-Email | listener, email account, activity (what is created or routed), filters |
| Email listener | account, folder, polling, blocked flag |
| Service-SOAP | WSDL/operations, WS-Security, consumers |
| JMS/MQ | provider, destination, message format, acknowledgement |
| Service package | auth type, access group, requires-authentication |

Sources: docs-previous.pega.com data-management-and-integration/87 (service packages, Service-REST), help_v74 listener pages,
docs.pega.com JMS listener and JMS MDB pages.
