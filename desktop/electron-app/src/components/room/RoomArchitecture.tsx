import React from "react";
import { ROOM_CEILING, ROOM_FLOOR, ROOM_RADIUS, WALLS, wallAngle } from "../../lib/roomGeometry";

export const RoomArchitecture = React.memo(function RoomArchitecture() {
  const diameter = ROOM_RADIUS * 2;
  const plane = { width: diameter, height: diameter };
  return <>
    <div aria-hidden="true" className="cy-studio-floor" style={{ ...plane,
      transform: "translate3d(-" + ROOM_RADIUS + "px," + ROOM_FLOOR + "px,-" + ROOM_RADIUS + "px) rotateX(90deg)" }}>
      <i className="cy-studio-sunpatch" />
    </div>
    <div aria-hidden="true" className="cy-studio-ceiling" style={{ ...plane,
      transform: "translate3d(-" + ROOM_RADIUS + "px," + ROOM_CEILING + "px," + ROOM_RADIUS + "px) rotateX(-90deg)" }}>
      <div className="cy-studio-skylight"><i /><i /><i /><i /></div>
      <div className="cy-studio-ceiling-joists"><i /><i /><i /></div>
    </div>
    {WALLS.map(wall => (
      <div key={wall} aria-hidden="true" className="cy-studio-wall" data-wall={wall}
        style={{ width: diameter, height: ROOM_FLOOR - ROOM_CEILING,
          transform: "rotateY(" + wallAngle(wall) + "deg) translate3d(-" + ROOM_RADIUS + "px," + ROOM_CEILING + "px,-" + ROOM_RADIUS + "px)" }}>
        <div className="cy-studio-clerestory"><i /><i /><i /><i /><i /></div>
        <div className="cy-studio-wainscot" />
        <div className="cy-studio-sill" />
      </div>
    ))}
  </>;
});

