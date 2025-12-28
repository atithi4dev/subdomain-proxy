const http = require('http');
const express = require('express');
const Docker = require("dockerode");
const httpProxy = require("http-proxy");

const docker = new Docker({ socketPath: "/var/run/docker.sock" })
const proxy = httpProxy.createProxy({});

const managementAPI = express();
const db = new Map();

docker.getEvents(function (err, stream) {
    if (err) {
        console.log(`Error in getting events`, err);
        return;
    }

    // STREAMED DATA 
    // {
    //   "Type": "container",
    //   "Action": "start",
    //   "Actor": {
    //     "ID": "e90e34656806",
    //     "Attributes": {
    //       "image": "node:18",
    //       "name": "veren-build-42"
    //     }
    //   },
    //   "time": 1735401203,
    //   "timeNano": 1735401203123456789
    // }

    stream.on("data", async (chunk) => {
try {
            if (!chunk) return;
        const event = JSON.parse(chunk.toString());

        if (event.Type === "container" && event.Action == "start") {
            console.log("Container ID",event.Actor.ID);
            const container = docker.getContainer(event.Actor.ID);

            const containerInfo = await container.inspect();

            const containerName = containerInfo.Name.substring(1); // starts with "/" => /name
            const networks = containerInfo.NetworkSettings.Networks;
            const networkName = Object.keys(networks)[0];  // "reverse-proxy_default"
            const ipAddress = networks[networkName].IPAddress

            const exposedPort = Object.keys(containerInfo.Config.ExposedPorts);
            let defaultPort = null;
            if (exposedPort && exposedPort.length > 0) {
                const [port, type] = exposedPort[0].split('/')
                if (type === 'tcp') {
                    defaultPort = port;
                }
            }

            console.log(`Registering ${containerName}.localhost ---> http://${ipAddress}:${defaultPort}`)

            db.set(containerName, { containerName, ipAddress, defaultPort })
        }
} catch (error) {
    console.log("CHUNK ISSUE");
}
    })

})


const reverseProxyApp = express()

reverseProxyApp.use(function (req, res) {
    const hostname = req.hostname;
    const subdomain = hostname.split('.')[0];

    if (!db.has(subdomain)) return res.status(404).end("Not Found");

    const { ipAddress, defaultPort } = db.get(subdomain)

    const target = `http://${ipAddress}:${defaultPort}`;

    console.log(`Forwarding ${hostname} --> ${target}`);

    return proxy.web(req, res, { target, changeOrigin: true, ws: true });

})


const reverseProxy = http.createServer(reverseProxyApp);

reverseProxy.on('upgrade', function (req, socket, head) {
    const hostname = req.headers.host;
    const subdomain = hostname.split('.')[0];

    if (!db.has(subdomain)) {
        socket.end();
        return;
    }

    const { ipAddress, defaultPort } = db.get(subdomain)

    const target = `http://${ipAddress}:${defaultPort}`;

    console.log(`Forwarding WS ${hostname} --> ${target}`);

    return proxy.ws(req, socket, head, { target, ws: true });
});

managementAPI.post("/containers", async (req, res) => {
    const { image, tag = "lastest" } = req.body;

    let imageAlreadyExist = false;

    const images = docker.listImages();

    for (const systemImage of images) {
        for (const systemTag of systemImage.RepoTags) {
            if (systemTag === `${image}:${tag}`) {
                imageAlreadyExist = true;
                break;
            }
        }

        if (imageAlreadyExist) break;
    }

    if (!imageAlreadyExist) {
        console.log(`Pullig Image: ${image}:${tag}`)
        await docker.pull(`${image}:${tag}`);
    }

    // node_modules/@types/dockerode/index.d.ts
    const container = await docker.createContainer({
        Image: `${image}:${tag}`,
        Tty: false,
        HostConfig: {
            AutoRemove: true,
            NetworkMode: "reverse-proxy_default"
        }
    })

    await container.start();

    return res.status(200).json({
        success: "true",
        container: `${(await container.inspect()).Name}.localhost`,
    })
})



managementAPI.listen(8080, () => {
    console.log(`Management Api is running on port : 8080`)
})
reverseProxy.listen(80, () => {
    console.log(`Reverse Proxy is running on port : 80`)
})