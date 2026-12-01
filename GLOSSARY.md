# Fuochista

The language of a household controlling its pellet boiler stove through the vendor's cloud, beyond what the official app allows.

## Language

**Stove**:
The household's Klover pellet boiler stove. It heats the basement directly and the water of the radiators in the whole house.
_Avoid_: boiler, heater, thermo-stove

**Chrono**:
The on/off timer stored inside the **Stove** and edited from the official app or the stove's panel. Fuochista keeps it switched off.
_Avoid_: schedule, timer, program (for this meaning)

**Program**:
A Fuochista plan of timed **Steps** that lives in Fuochista, not in the **Stove**: when a step's time comes, Fuochista sends the commands itself, as if the user had pressed the buttons.
_Avoid_: schedule, chrono, timer

**Step**:
One timed entry of a **Program**: at a given time, the state the **Stove** should be put in (on or off, power, fan, water temperature).
_Avoid_: slot, phase, event

**Day group**:
A set of weekdays within a **Program** that share the same ordered list of **Steps**. Each weekday belongs to at most one day group of a Program.
_Avoid_: day type, profile

**Water temperature**:
The radiator water setpoint of the **Stove**. With no buffer tank, it is the only temperature the household sets, and the stove modulates its power to hold it.
_Avoid_: boiler temperature, H2O, water setpoint

**Measured water temperature**:
The temperature the radiator water in the **Stove** actually is at a given read, as the stove reports it. Fuochista only shows it: it is never set, and it rises toward the **Water temperature** as the stove heats.
_Avoid_: current temperature, actual temperature, water temperature (for this meaning)

**Ranges**:
The values a **Stove** accepts for power, fan and **Water temperature**: those its register map declares, corrected by Fuochista where the map is wrong (fan 0, off, is allowed). Manual commands, **Programs** and **Steps** are all checked against them.
_Avoid_: limits, bounds

**Active Program**:
The one **Program** whose **Steps** Fuochista is currently following. Several Programs can be saved; only one is active, and it can be paused without being deleted.
_Avoid_: current schedule, enabled program

**Skipped Step**:
A **Step** that could not be applied within its 15-minute grace window (the cloud was unreachable, a protection kept refusing it, or the next Step came first), or that sets a value outside its **Stove**'s **Ranges**, which is skipped at once. It is not replayed later; the household is notified. A "switch off" Step is never skipped: it is retried until it succeeds. Steps that fell while the service was down are not replayed either.
_Avoid_: missed step, failed step
