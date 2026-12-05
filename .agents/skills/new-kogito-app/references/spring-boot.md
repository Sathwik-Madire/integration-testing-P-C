# Kogito on Spring Boot: scaffold

The dependency set and plugins mirror the upstream `process-springboot-example`. Every `{{token}}` below is filled as described in `SKILL.md`; no project name, package, port or version is written into this template. The combination in the standard's version table was verified (Kogito, Spring Boot, JDK 21 compiling for the Java release, Maven 3.9.16).

## Contents

- pom.xml
- src/main/java/{{basePackagePath}}/{{applicationClass}}.java
- src/main/resources/application.properties
- Run

## pom.xml

`spring-boot-starter-parent` is the parent. Kogito is added through its Spring Boot BOM, and its Maven plugin generates the process code.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 http://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>
  <parent>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-parent</artifactId>
    <version>{{springBootVersion}}</version>
    <relativePath/>
  </parent>
  <groupId>{{groupId}}</groupId>
  <artifactId>{{artifactId}}</artifactId>
  <version>1.0.0-SNAPSHOT</version>

  <properties>
    <java.version>{{javaRelease}}</java.version>
    <kogito.version>{{kogitoVersion}}</kogito.version>
  </properties>

  <dependencyManagement>
    <dependencies>
      <dependency>
        <groupId>org.kie.kogito</groupId>
        <artifactId>kogito-spring-boot-bom</artifactId>
        <version>${kogito.version}</version>
        <type>pom</type>
        <scope>import</scope>
      </dependency>
    </dependencies>
  </dependencyManagement>

  <dependencies>
    <dependency>
      <groupId>org.jbpm</groupId>
      <artifactId>jbpm-spring-boot-starter</artifactId>
    </dependency>
    <dependency>
      <groupId>org.kie</groupId>
      <artifactId>kie-addons-springboot-process-management</artifactId>
    </dependency>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-actuator</artifactId>
    </dependency>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-test</artifactId>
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
        <groupId>org.kie.kogito</groupId>
        <artifactId>kogito-maven-plugin</artifactId>
        <version>${kogito.version}</version>
        <executions>
          <execution>
            <goals>
              <goal>generateModel</goal>
            </goals>
          </execution>
        </executions>
      </plugin>
      <plugin>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-maven-plugin</artifactId>
        <executions>
          <execution>
            <goals>
              <goal>repackage</goal>
            </goals>
          </execution>
        </executions>
      </plugin>
    </plugins>
  </build>
</project>
```

`kogito-maven-plugin` `generateModel` is required: without it no `Process` beans or REST endpoints are generated. `jbpm-with-drools-spring-boot-starter` can replace `jbpm-spring-boot-starter` when the project uses rules.

## src/main/java/{{basePackagePath}}/{{applicationClass}}.java

```java
package {{basePackage}};

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication(scanBasePackages = { "org.kie.kogito.**", "{{basePackage}}" })
public class {{applicationClass}} {

    public static void main(String[] args) {
        SpringApplication.run({{applicationClass}}.class, args);
    }
}
```

Two rules:
- Never name this class `Application`. Kogito generates `org.kie.kogito.app.Application`; the duplicate bean name fails startup with `ConflictingBeanDefinitionException`. `{{applicationClass}}` is derived from the project name (`SKILL.md`).
- `scanBasePackages` must include `org.kie.kogito.**` and the `drools:packageName` of every BPMN. When every process uses `{{basePackage}}` as its package it is covered; add `"<bpmn package>.**"` for any other package.

## src/main/resources/application.properties

```properties
server.port={{port}}
```

`{{port}}` comes from the standard (its default keeps C8 Run on 8080 free).

## Run

```
mvn -B clean package
mvn clean compile spring-boot:run
curl -s http://localhost:{{port}}/actuator/health
```

**The app does not start until at least one BPMN process exists.** With none, Kogito generates no `org.kie.kogito.process.Processes` bean and startup fails with "Consider defining a bean of type 'org.kie.kogito.process.Processes'". `mvn clean package` still succeeds, so add the first process (see `kogito-bpmn`) before running.

Once a process exists, each process `id` gets `POST /<id>`; Swagger UI is at `/swagger-ui/index.html`, the OpenAPI document at `/v3/api-docs` and process management at `/management/processes/` (the trailing slash is required).
