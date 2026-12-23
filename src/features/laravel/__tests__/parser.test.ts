import { describe, expect, it } from "vitest";
import { parseRouteFile } from "../parser";

const SOURCE = `<?php
use App\\Http\\Controllers\\Admin\\AfterSaleController;
use App\\Http\\Controllers\\Admin\\ToolsController;

Route::group(['prefix' => 'after-sale'], function () {
    Route::post('import', [AfterSaleController::class, 'import']);
    Route::get('export', [AfterSaleController::class, 'export']);
});

Route::middleware(['auth'])->group(function () {
    Route::get('/tools/importShipOrder', 'Admin\\ToolsController@importShipOrder')->name('tools.import');
});

Route::prefix('api')->name('api.')->group(function () {
    Route::get('users', [ToolsController::class, 'list'])->name('users');
});

Route::group(['prefix' => 'admin', 'namespace' => 'Admin'], function () {
    Route::get('orders', 'OrderController@index');
});

Route::resource('photos', 'PhotoController');
Route::view('/welcome', 'welcome');
Auth::routes();
`;

function route(source: string, name: string | null) {
  return parseRouteFile(source).routes.find((r) => r.name === name);
}

function controller(name: string | null) {
  return route(SOURCE, name)?.action.controller;
}

describe("Laravel route parser", () => {
  it("reads array actions inside prefix groups", () => {
    expect(controller("after-sale.import")).toBeUndefined();
    const routes = parseRouteFile(SOURCE).routes;
    const imported = routes.find((r) => r.uri === "after-sale/import");
    expect(imported?.action.controller).toEqual({
      controller: "App\\Http\\Controllers\\Admin\\AfterSaleController",
      method: "import",
    });
  });

  it("reads string actions and chained names", () => {
    expect(controller("tools.import")).toEqual({
      controller: "App\\Http\\Controllers\\Admin\\ToolsController",
      method: "importShipOrder",
    });
  });

  it("combines fluent prefix/name groups", () => {
    expect(controller("api.users")).toEqual({
      controller: "App\\Http\\Controllers\\Admin\\ToolsController",
      method: "list",
    });
    expect(route(SOURCE, "api.users")?.uri).toBe("api/users");
  });

  it("applies a group namespace to string actions", () => {
    expect(controller("admin.orders")).toBeUndefined();
    const orders = parseRouteFile(SOURCE).routes.find((r) => r.uri === "admin/orders");
    expect(orders?.action.controller).toEqual({
      controller: "App\\Http\\Controllers\\Admin\\OrderController",
      method: "index",
    });
  });

  it("expands resource routes", () => {
    expect(controller("photos.show")).toEqual({
      controller: "App\\Http\\Controllers\\PhotoController",
      method: "show",
    });
    expect(controller("photos.destroy")?.method).toBe("destroy");
  });

  it("records view routes and Auth::routes()", () => {
    const view = parseRouteFile(SOURCE).routes.find((r) => r.action.view === "welcome");
    expect(view?.uri).toBe("welcome");
    expect(parseRouteFile(SOURCE).hasAuthRoutes).toBe(true);
  });
});
