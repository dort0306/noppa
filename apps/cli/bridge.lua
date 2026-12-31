-- Fallback for hosts that block named pipes. Emit the same events as JSON IPC.
local utils = require 'mp.utils'
local function emit(event)
    io.stdout:write(utils.format_json(event), "\n")
    io.stdout:flush()
end
mp.register_event("file-loaded", emit)
mp.register_event("end-file", emit)
for _, name in ipairs({"time-pos", "pause"}) do
    mp.observe_property(name, "native", function(key, value)
        emit({event="property-change", name=key, data=value})
    end)
end

-- Read only complete, controller-published messages in sequence.
local index = 0
mp.add_periodic_timer(0.05, function()
    local file = io.open(os.getenv("NOPPA_CHANNEL") .. "/" .. index, "rb")
    if not file then return end
    local cmd = utils.parse_json(file:read("*a"))
    file:close()
    index = index + 1
    if cmd[1] == "loadfile" or cmd[1] == "stop" or cmd[1] == "quit" or cmd[1] == "seek" then
        mp.command_native(cmd)
    end
end)

