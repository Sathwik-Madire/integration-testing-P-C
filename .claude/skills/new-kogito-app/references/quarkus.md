# Kogito on Quarkus: scaffold

The dependency set mirrors the upstream `process-quarkus-example`. Every `{{token}}` below is filled as described in `SKILL.md`; no project name, package, port or version is written into this template. The combination in the standard's version table was verified (Kogito, Quarkus, JDK 21 compiling for the Java release, Maven 3.9.16).

## Contents

- pom.xml
- src/main/resources/application.properties
- Run

## pom.xml

No parent pom. Quarkus and Kogito are wired through two imported BOMs.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 http://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>
  <groupId>{{groupId}}</groupId>
  <artifactId>{{artifactId}}</artifactId>
  <version>1.0.0-SNAPSHOT</version>

  <properties>
    <maven.compiler.release>{{javaRelease}}</maven.compiler.release>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
    <quarkus.platform.version>{{quarkusVersion}}</quarkus.platform.version>
    <kogito.version>{{kogitoVersion}}</kogito.version>
  </properties>

  <dependencyManagement>
    <dependencies>
      <dependency>
        <groupId>io.quarkus</groupId>
        <artifactId>quarkus-bom</artifactId>
        <version>${quarkus.platform.version}</version>
        <type>pom</type>
        <scope>import</scope>
      </dependency>
      <dependency>
        <groupId>org.kie.kogito</groupId>
        <artifactId>kogito-bom</artifactId>
        <version>${kogito.version}</version>
        <type>pom</type>
        <scope>import</scope>
      </dependency>
    </dependencies>
  </dependencyManagement>

  <dependencies>
    <dependency>
      <groupId>org.jbpm</groupId>
      <artifactId>jbpm-with-drools-quarkus</artifactId>
    </dependency>
    <dependency>
      <groupId>org.kie</groupId>
      <artifactId>kie-addons-quarkus-process-management</artifactId>
    </dependency>
    <dependency>
      <groupId>io.quarkus</groupId>
      <artifactId>quarkus-resteasy</artifactId>
    </dependency>
    <dependency>
      <groupId>io.quarkus</groupId>
      <artifactId>quarkus-resteasy-jackson</artifactId>
    </dependency>
    <dependency>
      <groupId>io.quarkus</groupId>
      <artifactId>quarkus-smallrye-openapi</artifactId>
    </dependency>
    <dependency>
      <groupId>io.quarkus</groupId>
      <artifactId>quarkus-smallrye-health</artifactId>
    </dependency>
    <dependency>
      <groupId>io.quarkus</groupId>
      <artifactId>quarkus-junit5</artifactId>
      <scope>test</scope>
    </dependency>
    <dependency>
      <groupId>io.rest-assured</groupId>
      <artifactId>rest-assured</artifactId>
      <scope>test</scope>
    </dependency>
  </dependencies>

  <build>
    <plugins>
      <plugin>
        <groupId>io.quarkus</groupId>
        <artifactId>quarkus-maven-plugin</artifactId>
        <version>${quarkus.platform.version}</version>
        <extensions>true</extensions>
        <executions>
          <execution>
            <goals>
              <goal>build</goal>
            </goals>
          </execution>
        </executions>
      </plugin>
      <plugin>
        <artifactId>maven-surefire-plugin</artifactId>
        <configuration>
          <systemPropertyVariables>
            <java.util.logging.manager>org.jboss.logmanager.LogManager</java.util.logging.manager>
          </systemPropertyVariables>
        </configuration>
      </plugin>
    </plugins>
  </build>
</project>
```

`quarkus-resteasy` and `quarkus-resteasy-jackson` serve the generated REST endpoints; `quarkus-smallrye-openapi` and `quarkus-smallrye-health` give `/q/openapi`, `/q/swagger-ui/` and `/q/health`. The Kogito code generator runs as part of the Quarkus build, so there is no separate Kogito plugin.

## src/main/resources/application.properties

```properties
quarkus.swagger-ui.always-include=true
quarkus.http.port={{port}}
quarkus.http.test-port=0
```

`{{port}}` comes from the standard (its default keeps C8 Run on 8080 free); `test-port=0` lets tests pick a free port.

## Run

```
mvn -B clean package
mvn clean compile quarkus:dev          # live reload, Dev UI at /q/dev-ui/, debug port 5005
curl -s http://localhost:{{port}}/q/health
```

The app starts and reports `UP` before any process exists. Once a BPMN is added, each process `id` gets `POST /<id>`; Swagger UI is at `/q/swagger-ui/`, the OpenAPI document at `/q/openapi` and process management at `/management/processes`.
